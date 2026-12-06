// Compare both ledgers through genuine OAuth/PostgREST on the same populated data.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { readNoPreferenceDay } from "../../app/lib/no-preference.server.ts";
import { withBusiness } from "../practitioner-schedules/acceptance-fixture.mjs";
import {
  ok,
  rpc,
  sql,
  withdrawClient,
} from "../practitioner-schedules/fixture.mjs";
import { configurePractice } from "./practice-fixture.mjs";
import { stages } from "./stages.mjs";
import {
  relations,
  summary,
  functions,
  security,
} from "./upgrade-inventory.mjs";

const practice = await configurePractice();
const selected = { ...practice.ids, start_ms: practice.day.starts[0] };
const offer = await practice.call(practice.first, "creation_review", selected);
const command = {
  ...selected,
  request_key: randomUUID(),
  review: offer.review,
  receipt_only: false,
};
const committed = await practice.call(
  practice.first,
  "commit_creation",
  command,
);
assert.ok(committed.appointment_id);
const permittedPolicyChanges = new Set([
  "workspace_identity",
  "workspace_identity_settings",
  "appointment_occupancy_read",
  "exception_read",
  "schedule_eligibility_read",
  "exception_location_read",
  "schedule_read",
  "schedule_service_read",
  "schedule_staff_read",
  "schedule_timezone_read",
]);
const membership = () =>
  sql(
    "select jsonb_agg(to_jsonb(m) order by roleid,member,grantor) from pg_auth_members m",
  );
async function upgrade(index, added, grantees) {
  const history = summary(),
    before = JSON.parse(functions()),
    policies = security(),
    grants = membership();
  execFileSync(
    process.execPath,
    ["local/workspace/install-agenda.mjs", process.argv[2], stages[index]],
    { stdio: "inherit" },
  );
  assert.equal(summary(), history, "historic table rows and receipts");
  assert.equal(membership(), grants, "role memberships");
  const after = JSON.parse(functions()),
    current = security();
  for (const [key, value] of Object.entries(before))
    assert.deepEqual(after[key], value, key);
  const additions = Object.keys(after).filter(
    (key) => !Object.hasOwn(before, key),
  );
  assert.deepEqual(additions, [added]);
  const [owner, definer, settings, acl] = after[added];
  assert.equal(owner, "postgres");
  assert.equal(definer, true);
  assert.ok(settings.includes('search_path=""'));
  assert.deepEqual(Object.keys(acl).sort(), ["postgres", ...grantees].sort());
  const changed = new Set();
  for (const [key, value] of Object.entries(policies)) {
    const name = key.slice(key.lastIndexOf(".") + 1);
    if (
      index === 26 &&
      key.startsWith("policy:") &&
      permittedPolicyChanges.has(name)
    ) {
      assert.deepEqual(current[key].slice(0, 3), value.slice(0, 3), key);
      assert.notEqual(current[key][3], value[3], key);
      assert.equal(current[key][4], value[4], key);
      changed.add(name);
    } else assert.deepEqual(current[key], value, key);
  }
  if (index === 26) assert.deepEqual(changed, permittedPolicyChanges);
  for (const key of Object.keys(current).filter(
    (key) => !Object.hasOwn(policies, key),
  ))
    assert.ok(
      index === 27 && key.includes("reserve_internal.named_desk_envelopes"),
      key,
    );
  assert.deepEqual(
    await practice.call(practice.first, "commit_creation", {
      ...command,
      receipt_only: true,
    }),
    committed,
  );
  console.log(
    "Preserved populated data, real receipt and prior routine authority",
    JSON.stringify({
      ledger: 31 + index,
      tables: relations.length,
      existingRoutines: Object.keys(before).length,
      disposableCatalogueFixture: Object.keys(before).filter((k) =>
        k.includes("reserve_sample_catalogue("),
      ).length,
      policiesChanged: changed.size,
      added,
    }),
  );
}

await withBusiness(async (f) => {
  const staff = await f.addPerson();
  await f.setZone("America/New_York");
  await f.addPerson();
  const target = f.target;
  for (const [person, location, date, opens, closes] of [
    [staff, null, "2026-03-08", null, null],
    [null, f.locations[0].id, "2026-07-06", null, null],
    [staff, null, "2026-11-01", 720, 780],
  ]) {
    await f.write("save_dated_exception", {
      entry: randomUUID(),
      practitioner: person,
      location,
      on_date: date,
      opens,
      closes,
      expected: 0,
      cancel: false,
    });
  }
  await f.write("save_extra_availability", {
    entry: randomUUID(),
    practitioner: f.people[1],
    on_date: "2026-11-01",
    opens: 720,
    closes: 780,
    expected: 0,
    cancel: false,
  });
  async function capture() {
    const start = performance.now(),
      results = [],
      decisions = [];
    for (const date of ["2026-03-08", "2026-07-06", "2026-11-01"])
      for (const index of [0, 1]) {
        const args = {
          target,
          location: f.locations[index].id,
          service: f.services[index].id,
          on_date: date,
        };
        const data = await ok(
          await rpc(f.token, "read_no_preference_day", args),
        );
        results.push(data);
        const day = await readNoPreferenceDay(
          async () => globalThis.Response.json(data),
          args,
          () => ({ earliest: 0, interval: 15, occupied: [] }),
        );
        const checks = [];
        for (let instant = data.start; instant < data.end; instant += 60000)
          checks.push(day.check(instant));
        decisions.push([day.list(), checks]);
        for (const person of f.people)
          results.push(
            await ok(
              await rpc(f.token, "read_service_day", {
                ...args,
                practitioner: person,
                mode: "NAMED",
              }),
            ),
          );
      }
    results.push(await ok(await rpc(f.token, "workspace_context", { target })));
    assert.equal(results[0].candidate_count, 2);
    return { results, decisions, ms: Math.round(performance.now() - start) };
  }
  const old = await capture();
  await upgrade(
    26,
    "reserve_internal.current_permission_rows(text[],boolean)",
    ["reserve_schedule_executor", "reserve_workspace_reader"],
  );
  const current = await capture();
  assert.deepEqual(current.results, old.results);
  assert.deepEqual(current.decisions, old.decisions);
  console.log(
    "Equal ordered projections, slot assignments and per-minute candidate decisions",
    JSON.stringify({
      responses: old.results.length,
      instants: old.decisions.reduce((n, item) => n + item[1].length, 0),
      v56Ms: old.ms,
      v57Ms: current.ms,
    }),
  );
});
await upgrade(27, "reserve_internal.permitted_named_desk(uuid,uuid,text)", [
  "reserve_lifecycle_executor",
  "reserve_booking_executor",
]);
withdrawClient(practice.client);
