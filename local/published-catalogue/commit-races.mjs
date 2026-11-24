import pg from "pg";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { dayConnection } from "./day-reader.mjs";
import { keyFile } from "./fixture.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import console from "node:console";
import { sql } from "../practitioner-schedules/fixture.mjs";
import { approve, decision } from "./fixture.mjs";
async function held(statement, contend) {
  const child = spawn(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_reserve_m32_local",
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const ended = once(child, "close"),
    lines = createInterface({ input: child.stdout });
  child.stderr.resume();
  try {
    const ready = once(lines, "line");
    child.stdin.write(
      "begin isolation level serializable;" + statement + ";select 'ready';\n",
    );
    const state = await Promise.race([ready, ended]);
    assert.equal(state[0], "ready");
    const attempt = contend();
    let waiting = false;
    for (let i = 0; i < 12; i++) {
      waiting =
        sql(
          "select exists(select from pg_stat_activity where usename='reserve_sample_commit_transport' and cardinality(pg_blocking_pids(pid))>0)",
        ) === "t";
      if (waiting) break;
      await delay(20);
    }
    child.stdin.end("commit;\n");
    assert.equal((await ended)[0], 0);
    const outcome = await attempt;
    assert(waiting, "Expected a real waiting public transaction");
    return outcome;
  } finally {
    lines.close();
    if (!child.stdin.writableEnded) child.stdin.end("rollback;\n");
  }
}
export async function raceChanges({
  f,
  ids,
  prepare,
  submit,
  proposal,
  writer,
}) {
  const changed = (
    id,
  ) => `insert into reserve_internal.booking_form_revisions select r.tenant_id,r.item_id,r.family,r.revision+1,r.service_id,r.location_id,r.kind,r.wording||' Updated.',r.required,r.rules
   from reserve_internal.booking_form_revisions r join reserve_internal.booking_form_items i on i.tenant_id=r.tenant_id and i.id=r.item_id and i.published_revision=r.revision where r.tenant_id='${f.target}' and r.item_id='${id}';
   update reserve_internal.booking_form_items set published_revision=published_revision+1 where tenant_id='${f.target}' and id='${id}'`;
  for (const id of [ids.terms, ids.material]) {
    const ready = await prepare(await proposal(18));
    const result = await held(changed(id), () => submit(ready, "form race"));
    assert.equal(result.reason, "requirements_changed");
  }
  const config = await prepare(await proposal(18));
  try {
    assert.equal(
      (
        await held(
          `update reserve_internal.operator_booking_policies set external_busy_required=true where tenant_id='${f.target}' and staff_id='${f.mara}'`,
          () => submit(config, "schedule race"),
        )
      ).reason,
      "authority_unavailable",
    );
  } finally {
    sql(
      `update reserve_internal.operator_booking_policies set external_busy_required=false where tenant_id='${f.target}' and staff_id='${f.mara}'`,
    );
  }
  const tenant = "tenant_id='" + f.target + "'";
  const staff = tenant + " and staff_id='" + f.mara + "'";
  const schedule = "reserve_internal.practitioner_schedule_revisions";
  const previousWeek = sql(
    "select week from " +
      schedule +
      " where " +
      staff +
      " order by revision desc limit 1",
  );
  const appendWeek = (
    week,
  ) => `insert into ${schedule}(tenant_id,staff_id,revision,week,timezone,actor_user_id,actor_membership_id)
    select tenant_id,staff_id,revision+1,'${week}'::jsonb,timezone,actor_user_id,actor_membership_id from ${schedule} where ${staff} order by revision desc limit 1`;
  const target = await proposal(18);
  const absent = "reserve_internal.availability_exception_revisions";
  const exception = sql("select gen_random_uuid()");
  const blockDate = `insert into ${absent}(tenant_id,exception_id,revision,staff_id,local_date,timezone,blocked,cancelled,actor_user_id,actor_membership_id)
    select tenant_id,'${exception}',1,staff_id,'${target.date}',timezone,tstzrange(to_timestamp(${target.start}/1000.0),to_timestamp(${target.start}/1000.0)+interval '2 hours','[)'),false,actor_user_id,actor_membership_id
    from ${schedule} where ${staff} order by revision desc limit 1`;
  const cancelDate = `insert into ${absent}(tenant_id,exception_id,revision,staff_id,local_date,timezone,blocked,cancelled,actor_user_id,actor_membership_id)
    select tenant_id,exception_id,2,staff_id,local_date,timezone,blocked,true,actor_user_id,actor_membership_id from ${absent} where exception_id='${exception}'`;
  const edit = (table, column, from, to, scope) =>
    [to, from].map(
      (value) => `update ${table} set ${column}=${value} where ${scope}`,
    );
  for (const [label, change, restore] of [
    [
      "tenant suspension",
      ...edit(
        "reserve.tenants",
        "status",
        "'ACTIVE'",
        "'SUSPENDED'",
        `id='${f.target}'`,
      ),
    ],
    [
      "contact requirement",
      ...edit(
        "reserve_internal.booking_form_settings",
        "destination_kind",
        "'email'",
        "'telephone'",
        tenant,
      ),
    ],
    [
      "effective terms",
      ...edit(
        "reserve_internal.services",
        "duration_minutes",
        60,
        75,
        `${tenant} and id='${f.wheel}'`,
      ),
    ],
    [
      "staff location",
      ...edit(
        "reserve_internal.eligibility_links",
        "enabled",
        true,
        false,
        `${staff} and location_id='${f.river}' and kind='STAFF_LOCATION'`,
      ),
    ],
    [
      "working week",
      appendWeek("[[],[],[],[],[],[],[]]"),
      appendWeek(previousWeek),
    ],
    ["dated absence", blockDate, cancelDate],
  ]) {
    const ticket = await prepare(await proposal(18));
    try {
      const outcome = await held(change, () => submit(ticket, label));
      assert(
        !outcome.ok &&
          [
            "authority_unavailable",
            "requirements_changed",
            "terms_changed",
            "stale_time",
          ].includes(outcome.reason),
        label + ": " + JSON.stringify(outcome),
      );
      assert.equal(
        await writer.recover("alder-clay", ticket.key, ticket.secret),
        null,
      );
      console.log("PASS held", label, outcome.reason);
    } finally {
      sql("begin isolation level serializable;" + restore + ";commit");
      f.version = approve(f.target);
    }
  }
  const old = await prepare(await proposal(18));
  try {
    assert.equal(
      (
        await held(
          `delete from reserve_sample.publication where tenant_id='${f.target}'`,
          () => submit(old, "withdrawal race"),
        )
      ).reason,
      "authority_unavailable",
    );
  } finally {
    f.version = approve(f.target);
  }
  const revoke = await prepare(await proposal(18));
  try {
    const change = `update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id='${f.target}';
     create or replace function reserve_internal.account_publish_entitlement(target uuid)
     returns table(business_id uuid,product text,capability text,basis text,valid_from timestamptz,expires_at timestamptz,revoked_at timestamptz)
     language sql stable security invoker set search_path='' as $$select target,'reserve'::text,'publish'::text,'free_pilot'::text,'2020-01-01'::timestamptz,'2099-01-01'::timestamptz,now()$$`;
    assert.equal(
      (await held(change, () => submit(revoke, "Account race"))).reason,
      "authority_unavailable",
    );
    assert.equal(
      await writer.recover("alder-clay", revoke.key, revoke.secret),
      null,
    );
  } finally {
    decision(f.target);
  }
  const expiring = await prepare(await proposal(18));
  const stack = dirname(keyFile);
  const client = new pg.Client({
    ...dayConnection(stack),
    user: "reserve_sample_commit_transport",
    password: readFileSync(join(stack, "commit-transport-key"), "utf8"),
  });
  await client.connect();
  try {
    const expiry = sql("select clock_timestamp()+interval '4 seconds'");
    decision(f.target, { expires_at: expiry });
    await client.query("begin isolation level serializable");
    await client.query(
      "select reserve_sample.commit_booking($1,$2,$3,$4,$5,$6)",
      [
        "alder-clay",
        expiring.actor,
        expiring.key,
        expiring.secret,
        expiring.request,
        expiring.ticket,
      ],
    );
    await client.query(
      "select pg_sleep(greatest(0,extract(epoch from ($1::timestamptz-clock_timestamp())))+0.02)",
      [expiry],
    );
    await assert.rejects(client.query("commit"), {
      code: "P5400",
      message: "authority_unavailable",
    });
    assert.equal(
      await writer.recover("alder-clay", expiring.key, expiring.secret),
      null,
    );
  } finally {
    await client.end();
    decision(f.target);
  }
  console.log(
    "PASS expiry between successful writer statement and actual COMMIT rolls back the booking",
  );
  console.log(
    "PASS observed lock waits against policy, question, scheduling, publication withdrawal and Account revocation; stale transactions rolled back",
  );
}
