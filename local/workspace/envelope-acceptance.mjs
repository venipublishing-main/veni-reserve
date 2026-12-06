// Exercise the optional named desk restriction through real caller-token RPCs.
import assert from "node:assert/strict";
import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import console from "node:console";
import { randomUUID } from "node:crypto";
import {
  rpc,
  localProvider,
  sql,
  withdrawClient,
} from "../practitioner-schedules/fixture.mjs";
import { configurePractice } from "./practice-fixture.mjs";
import { enrollPractice } from "./pilot-enrollment.mjs";

const p = await configurePractice();
async function review(user, start) {
  const selected = { ...p.ids, start_ms: start };
  const offer = await p.call(user, "creation_review", selected);
  return {
    ...selected,
    review: offer.review,
    request_key: randomUUID(),
    receipt_only: false,
  };
}
async function refused(user, decision, reason) {
  const response = await rpc(user.access, "commit_creation", decision);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).message, reason);
  assert.deepEqual(
    await p.call(user, "commit_creation", { ...decision, receipt_only: true }),
    { recorded: false },
  );
}
// Competing operators issue different decisions against the same live revision.
async function moveOrCancel(p, booking) {
  const selected = { target: p.target, booking, expected: 1 };
  const day = await p.call(p.first, "appointment_move_day", {
    ...selected,
    on_date: p.date,
  });
  const intents = [
    {
      user: p.first,
      operation: "move_scheduled_appointment",
      decision: {
        ...selected,
        service: day.service,
        location: day.location,
        practitioner: day.practitioner,
        start_ms: day.starts.at(-1),
        review: day.review,
      },
    },
    {
      user: p.second,
      operation: "cancel_scheduled_appointment",
      decision: { ...selected, reason: "OTHER" },
    },
  ].map((x) => ({
    ...x,
    decision: { ...x.decision, request_key: randomUUID(), receipt_only: false },
  }));
  const attempt = await Promise.all(
    intents.map((x) => rpc(x.user.access, x.operation, x.decision)),
  );
  assert.equal(
    attempt.filter((r) => r.ok).length,
    1,
    "Exactly one revision wins",
  );
  for (const [i, x] of intents.entries()) {
    const outcome = await attempt[i].json();
    const recovered = await p.call(x.user, x.operation, {
      ...x.decision,
      receipt_only: true,
    });
    if (attempt[i].ok) {
      assert.equal(outcome.revision, 2);
      assert.deepEqual(recovered, outcome);
    } else {
      assert.ok(["40001", "PT409"].includes(outcome.code));
      assert.deepEqual(recovered, { recorded: false });
    }
  }
  const subject = ` where tenant_id='${p.target}' and appointment_id='${booking}'`;
  for (const relation of ["appointment_history", "appointment_outbox"])
    assert.equal(
      sql(
        "select count(distinct revision) from reserve_internal." +
          relation +
          subject,
      ),
      "2",
    );
}
// An enrolled desk can lose its seat while a reviewed booking is waiting.
async function changeSeatDuringBooking(practice, input) {
  const origin = new URL(localProvider.transportOrigin);
  assert.ok(["127.0.0.1", "127.0.0.2"].includes(origin.hostname));
  const db = new pg.Client({
    host: origin.hostname,
    port: Number(origin.port) + 1,
    user: "postgres",
    password: "postgres",
    database: "postgres",
    connectionTimeoutMillis: 5000,
  });
  await db.connect();
  let pending;
  try {
    await db.query("begin isolation level serializable");
    const swapped = await db.query(
      `update reserve_internal.named_desk_envelopes e set first_membership=m.id
       from reserve.memberships m where m.tenant_id=e.tenant_id and m.user_id=$2 and e.tenant_id=$1`,
      [practice.target, practice.owner.id],
    );
    assert.equal(swapped.rowCount, 1);
    pending = rpc(practice.first.access, "commit_creation", input);
    const until = Date.now() + 10000;
    for (;;) {
      const wait = await db.query(
        "select exists(select from pg_stat_activity w where pg_backend_pid()=any(pg_blocking_pids(w.pid))) blocked",
      );
      if (wait.rows[0].blocked) break;
      assert.ok(
        Date.now() < until,
        "Expected a booking waiting for the seat change",
      );
      await delay(20);
    }
    await db.query("commit");
    const attempted = await pending;
    assert.equal(attempted.ok, false);
    assert.ok(["40001", "PT409"].includes((await attempted.json()).code));
    await refused(practice.first, input, "operating_envelope");
  } finally {
    await db.query("rollback");
    await db.end();
    if (pending) await pending;
  }
  sql(`begin isolation level serializable; update reserve_internal.named_desk_envelopes e set first_membership=m.id
    from reserve.memberships m where m.tenant_id=e.tenant_id and m.user_id='${practice.first.id}' and e.tenant_id='${practice.target}';commit`);
}
try {
  const source = (
    await p.manage("admission_configuration", { after_service: null })
  ).business;
  const args = {
    expected: source.revision,
    request_key: randomUUID(),
    proposal: { mode: "INSTANT", suspended: false },
  };
  const reviewed = await p.manage("admission_decision", {
    ...args,
    action: "review",
    review: null,
  });
  await p.manage("admission_decision", {
    ...args,
    action: "commit",
    review: reviewed.review,
  });
  assert.equal(
    (await p.manage("admission_configuration", { after_service: null }))
      .business.effective,
    "INSTANT",
  );
  enrollPractice(p);
  assert.equal(
    (await p.manage("admission_configuration", { after_service: null }))
      .business.effective,
    "STAFF_ONLY",
  );
  const first = await review(p.first, p.day.starts[0]);
  const receipt = await p.call(p.first, "commit_creation", first);
  assert.ok(receipt.appointment_id);
  const otherSeat = await review(p.second, p.day.starts[3]);
  assert.ok(
    (await p.call(p.second, "commit_creation", otherSeat)).appointment_id,
  );
  await refused(
    p.owner,
    await review(p.owner, p.day.starts[6]),
    "operating_envelope",
  );
  await moveOrCancel(p, receipt.appointment_id);
  const outside = await review(p.first, p.day.starts[6]);
  const staffAttributes = {
    status: "ACTIVE",
    public_visible: false,
    sort_order: 3,
    name: "Synthetic roster",
    public_display_name: null,
    biography: null,
    online_bookable: false,
    no_preference_eligible: false,
  };
  let last;
  for (let i = 0; i < 4; i++) {
    last = await p.manage("save_tenant_staff", {
      staff: null,
      expected: 0,
      attributes: { ...staffAttributes, name: "Synthetic roster " + i },
    });
  }
  await refused(p.first, outside, "operating_envelope");
  await p.manage("save_tenant_staff", {
    staff: last.staff_id,
    expected: last.revision,
    attributes: { ...staffAttributes, status: "INACTIVE" },
  });

  const fifth = await review(p.first, p.day.starts[9]);
  assert.ok((await p.call(p.first, "commit_creation", fifth)).appointment_id);
  await changeSeatDuringBooking(p, await review(p.first, p.day.starts[6]));
  await p.manage("save_tenant_location", {
    location: null,
    expected: 0,
    attributes: {
      name: "Second synthetic location",
      kind: "PHYSICAL",
      status: "ACTIVE",
      public_visible: false,
      sort_order: 2,
      description: null,
      timezone_override: null,
    },
  });
  await refused(p.first, outside, "operating_envelope");
  assert.deepEqual(
    await p.call(p.first, "commit_creation", { ...first, receipt_only: true }),
    receipt,
  );
  const privileges =
    sql(`select bool_and(not has_any_column_privilege(r,'reserve_internal.named_desk_envelopes','select,insert,update,references')
    and not has_table_privilege(r,'reserve_internal.named_desk_envelopes','delete,truncate,trigger')
    and not has_function_privilege(r,'reserve_internal.permitted_named_desk(uuid,uuid,text)','execute')
    and not has_function_privilege(r,'reserve_internal.current_permission_rows(text[],boolean)','execute'))
    from unnest(array['authenticated','anon','service_role']) as r`);
  assert.equal(privileges, "t");
  assert.equal(
    (
      await rpc(p.foreign.access, "commit_creation", {
        ...first,
        receipt_only: true,
      })
    ).status,
    403,
  );
  withdrawClient(p.client);
  assert.equal(
    (
      await rpc(p.first.access, "commit_creation", {
        ...first,
        receipt_only: true,
      })
    ).status,
    403,
  );
  console.log(
    "PASS two seats, public mode overridden, five active practitioners allowed, six refused, concurrent move and cancellation, concurrent seat withdrawal, non-seat and second-location refusal, original receipt, foreign tenant, withdrawal and private grants",
  );
} finally {
  withdrawClient(p.client);
}
