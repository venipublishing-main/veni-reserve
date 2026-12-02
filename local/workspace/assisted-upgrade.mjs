import assert from "node:assert/strict";
import console from "node:console";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { authority } from "./staff-link-upgrade-catalog.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";

const tables = relations().filter(
  (t) =>
    ![
      "reserve.permissions",
      "reserve.role_permissions",
      "reserve_internal.booking_people_context",
    ].includes(t),
);
const people = () =>
  sql(
    "select md5(coalesce(string_agg((to_jsonb(p)-array['channel','recording_user_id','recording_membership_id'])::text,',' order by tenant_id,appointment_id),'')) from reserve_internal.booking_people_context p",
  );
const roles = () =>
  sql(
    "select jsonb_agg(to_jsonb(r) order by role_id,permission_code) from reserve.role_permissions r where permission_code not in ('booking_forms.read','booking_answers.record','booking_policies.record')",
  );
const previous = authority(),
  before = snapshot(tables),
  context = people(),
  pairs = roles();
assert.equal(
  sql(
    "select exists(select from reserve_internal.booking_consent_evidence) and exists(select from reserve_internal.customer_contact_changes)",
  ),
  "t",
);
execFileSync(
  process.execPath,
  [
    "local/workspace/install-agenda.mjs",
    process.argv[2],
    "20261202090000_reserve_assisted_booking.sql",
  ],
  { stdio: "inherit" },
);
assert.equal(snapshot(tables), before);
assert.equal(people(), context);
assert.equal(roles(), pairs);
assert.equal(
  sql(
    "select count(*) from reserve_internal.booking_people_context where channel<>'customer_booking' or recording_user_id is not null or recording_membership_id is not null",
  ),
  "0",
);
const after = authority(),
  routine = (x) => x.split("(")[0],
  removedFns = [
    "create_booking_decision",
    "creation_day",
    "creation_review",
  ].map((x) => "reserve_internal." + x);
const apis = [
  "creation_requirements",
  "review_booking",
  "commit_assisted_creation",
];
const helpers = [
  "require_booking",
  "validate_booking_answers",
  "assisted_mac",
  "creation_customer_label",
  "check_capture",
  "capture_proof",
  "assisted_stamp",
  "write_reviewed_booking",
];
for (const key of Object.keys(previous)) {
  const removed = previous[key].filter((x) => !after[key].includes(x)),
    added = after[key].filter((x) => !previous[key].includes(x));
  if (key === "functions") {
    assert.deepEqual(removed.map(routine).sort(), removedFns.sort());
    for (const old of removed)
      assert.ok(
        added.some((x) => x.startsWith(old.slice(0, old.lastIndexOf("|") + 1))),
      );
    assert.deepEqual(
      added.map(routine).sort(),
      [
        ...removedFns,
        ...apis.map((x) => "public.reserve_" + x),
        ...[...helpers, ...apis].map((x) => "reserve_internal." + x),
      ].sort(),
    );
    continue;
  }
  assert.deepEqual(removed, []);
  if (key === "execute") {
    assert.deepEqual(
      added
        .filter((x) => x.includes("|authenticated|"))
        .map(routine)
        .sort(),
      apis
        .flatMap((x) => ["public.reserve_" + x, "reserve_internal." + x])
        .sort(),
    );
    assert.deepEqual(
      added
        .filter((x) => x.includes("|reserve_booking_executor|"))
        .map(routine)
        .sort(),
      helpers.map((x) => "reserve_internal." + x).sort(),
    );
    assert.equal(added.length, 2 * apis.length + helpers.length);
  } else if (key === "columns" || key === "grants") {
    assert.ok(
      added.every(
        (x) =>
          x.startsWith("reserve_internal.") &&
          x.includes("|reserve_booking_executor|") &&
          x.endsWith("|f"),
      ),
    );
  } else if (key === "policies") {
    assert.deepEqual(added.map((x) => x.split("|")[1]).sort(), [
      "assisted_answer",
      "assisted_destination",
      "assisted_people",
      "assisted_policy_response",
      "read_capture_policy",
    ]);
    assert.ok(added.every((x) => x.includes("|reserve_booking_executor|")));
  } else assert.deepEqual(added, []);
}
assert.equal(
  sql("select count(*) from reserve_internal.assisted_capture_policy"),
  "0",
);
console.log(
  "PASS populated v50 upgrade. Operational records, public evidence, registration/correction and historical booking receipts preserved. Verified function, ownership, permission, RLS and membership delta.",
);
