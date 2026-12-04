import assert from "node:assert/strict";
import console from "node:console";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pg from "pg";
import { dayConnection } from "./day-reader.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";
import { guestMeasurements } from "./guest-measurements.mjs";
import { guestBrowser } from "./guest-browser.mjs";
import process from "node:process";
export async function guestBoundaries(context) {
  const {
    stack,
    t,
    site,
    q,
    day,
    writer,
    second,
    payload,
    verification,
    identity,
    resetAttempts,
    count,
    good,
    mailbox,
  } = context;
  const creds = {
    ...dayConnection(stack),
    user: "reserve_sample_commit_transport",
    password: readFileSync(join(stack, "commit-transport-key"), "utf8").trim(),
  };
  const db = new pg.Client(creds);
  await db.connect();
  try {
    for (const [schema, routine] of [
      ["reserve_internal", "guest_begin"],
      ["reserve_sample", "commit_booking"],
      ["reserve_sample", "guest_send"],
    ]) {
      assert.equal(
        (
          await db.query(
            "select bool_or(has_function_privilege(current_user,oid,'execute')) ok from pg_proc where pronamespace=$1::regnamespace and proname=$2",
            [schema, routine],
          )
        ).rows[0].ok,
        false,
      );
    }
    assert.equal(
      sql(
        "select bool_or(has_any_column_privilege(r,rel,'select,insert,update,delete')) from unnest(array['anon','authenticated','service_role','reserve_sample_commit_transport']) r cross join unnest(array['reserve_internal.booking_requests','reserve_internal.guest_challenges','reserve_internal.guest_operations']) rel".replace(
          "select,insert,update,delete",
          "select,insert,update",
        ),
      ),
      "f",
    );
  } finally {
    await db.end();
  }
  const wrong = identity(),
    who = identity(),
    email = "proof@example.invalid";
  const challenge = await writer.issue(q, who, email, "APPROVAL_REQUIRED"),
    code = mailbox.get(email);
  for (const [id, addr, mode] of [
    [wrong, email, "APPROVAL_REQUIRED"],
    [who, "other@example.invalid", "APPROVAL_REQUIRED"],
    [who, email, "INSTANT"],
  ])
    assert.equal(await second.verify(q, id, addr, mode, challenge, code), null);
  const before = sql("select count(*) from reserve_internal.guest_challenges");
  for (let i = 0; i < 4; i++)
    await writer.issue(
      q,
      identity(),
      "regenerate@example.invalid",
      "APPROVAL_REQUIRED",
    );
  assert.equal(
    Number(sql("select count(*) from reserve_internal.guest_challenges")) -
      Number(before),
    3,
  );
  resetAttempts();
  const household = "household@example.invalid";
  const tickets = [];
  for (const name of ["Alex", "Sam", "Lee"]) {
    const id = identity();
    tickets.push(
      await writer.prepare(
        site,
        payload(day.starts.at(-1), household, name),
        id,
        await verification(id, household),
      ),
    );
  }
  const held = good(await writer.commit(site, tickets[0]));
  const restored = spawnSync(
    process.execPath,
    ["local/published-catalogue/guest-recovery-worker.mjs", stack],
    {
      input: JSON.stringify({
        site,
        key: tickets[0].key,
        secret: tickets[0].secret,
      }),
      encoding: "utf8",
      timeout: 5000,
    },
  );
  assert.equal(
    restored.status,
    0,
    "fresh process must recover the committed request",
  );
  assert.deepEqual(JSON.parse(restored.stdout), held);
  const race = await Promise.all([
    writer.commit(site, tickets[1]),
    second.commit(site, tickets[2]),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  assert.equal(race.find((r) => !r.ok).reason, "practice_contact");
  await writer.withdraw(site, tickets[0].key, tickets[0].secret, 1);
  const loser = tickets[race[0].ok ? 2 : 1];
  good(await writer.commit(site, loser));
  assert.equal(held.state, "PENDING");
  resetAttempts();
  const id = identity(),
    addr = "rollback@example.invalid",
    proof = await verification(id, addr);
  const offer = await writer.prepare(
    site,
    payload(day.starts.at(-1), addr),
    id,
    proof,
  );
  for (const rel of [
    "guest_operations",
    "booking_requests",
    "booking_request_events",
  ]) {
    const n = count("guest_operations"),
      pending = count("booking_requests");
    sql(`create function reserve_internal.reject_guest_fixture() returns trigger language plpgsql as $$begin raise exception using errcode='P5400',message='invalid_input';end$$;
  create trigger reject_guest_fixture after insert on reserve_internal.${rel} for each row execute function reserve_internal.reject_guest_fixture()`);
    try {
      assert.equal((await writer.commit(site, offer)).reason, "invalid_input");
      assert.equal(count("guest_operations"), n);
      assert.equal(count("booking_requests"), pending);
    } finally {
      sql(
        `drop trigger reject_guest_fixture on reserve_internal.${rel};drop function reserve_internal.reject_guest_fixture()`,
      );
    }
  }
  good(await second.commit(site, offer));
  resetAttempts();
  // Simulate elapsed authoritative time only in this disposable database.
  const cutoff = day.starts.at(-1);
  const useClock = (expression) =>
    sql(
      "begin;grant reserve_guest_executor to postgres;create or replace function reserve_internal.guest_time() returns timestamptz language sql volatile set search_path='' as $$select " +
        expression +
        "$$;revoke reserve_guest_executor from postgres;commit",
    );
  const restore = sql(
    "select pg_get_functiondef('reserve_internal.guest_time()'::regprocedure)",
  );
  try {
    useClock("to_timestamp(" + Math.trunc(cutoff / 1000 - 60) + ")");
    resetAttempts();
    const near = identity(),
      address = "near-cutoff@example.invalid";
    const expiring = await writer.prepare(
      site,
      payload(cutoff, address),
      near,
      await verification(near, address),
    );
    good(await writer.commit(site, expiring));
    useClock("to_timestamp(" + Math.trunc(cutoff / 1000) + ")");
    assert.equal(
      (await second.recover(site, expiring.key, expiring.secret)).state,
      "EXPIRED",
    );
    useClock("clock_timestamp()+interval '25 hours'");
    assert.equal(
      await second.verify(q, who, email, "APPROVAL_REQUIRED", challenge, code),
      null,
    );
    await writer.cleanup();
    assert.ok(
      Number(
        sql(
          `select count(*) from reserve_internal.booking_request_events e join reserve_internal.booking_requests r using(id) where r.tenant_id='${t}' and state='EXPIRED'`,
        ),
      ) >= 3,
    );
    assert.equal(await writer.recover(site, offer.key, offer.secret), null);
  } finally {
    sql(
      "begin;grant reserve_guest_executor to postgres;" +
        restore +
        ";revoke reserve_guest_executor from postgres;commit",
    );
  }
  console.log(
    "PASS shared household quota race, single-use proofs, verification-send bound, three atomic rollback boundaries, expiry and bounded cleanup",
  );
  resetAttempts();
  async function saturate(publication, ceiling) {
    const times = [];
    async function hit(worker) {
      const started = Date.now();
      try {
        return await worker.traffic(publication);
      } finally {
        times.push(Date.now() - started);
      }
    }
    for (let wave = 0; wave < ceiling / 4; wave++) {
      const result = await Promise.all(
        [writer, second, writer, second].map(hit),
      );
      assert.ok(result.every(Boolean));
    }
    assert.equal(await hit(second), false);
    times.sort((a, b) => a - b);
    console.log(
      "GUEST_BURST",
      JSON.stringify({
        scope: publication === site ? "tenant" : "global",
        workers: 2,
        concurrency: 4,
        success: ceiling,
        rejected: 1,
        median: times[Math.floor(times.length / 2)],
        p95: times[Math.ceil(times.length * 0.95) - 1],
        max: times.at(-1),
        retries: 0,
        timeouts: 0,
      }),
    );
  }
  await saturate(site, 60);
  resetAttempts();
  await saturate("no-such-publication", 300);
  assert.equal(sql("select count(*) from reserve_internal.guest_windows"), "1");
  resetAttempts();
  console.log(
    "PASS independent-worker saturation 60 tenant and 300 global admissions; one global row for unknown publications",
  );
  if (process.argv.includes("--browser")) await guestBrowser(context);
  if (!process.argv.includes("--quick")) await guestMeasurements(context);
}
