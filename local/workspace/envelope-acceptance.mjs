// Exercise the optional named desk restriction through real caller-token RPCs.
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import {
  rpc,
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
    "PASS two seats, public mode overridden, five active practitioners allowed, six refused, non-seat and second-location refusal, original receipt, foreign tenant, withdrawal and private grants",
  );
} finally {
  withdrawClient(p.client);
}
