import assert from "node:assert/strict";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import process from "node:process";
import {
  approveClient,
  withdrawClient,
  sql,
  rpc,
} from "../practitioner-schedules/fixture.mjs";
import { configurePractice } from "./practice-fixture.mjs";
import {
  functions,
  security,
  summary,
  relations,
} from "./upgrade-inventory.mjs";
import { stages } from "./stages.mjs";

const p = await configurePractice(),
  query = {
    target: p.target,
    service: p.service,
    location: p.location,
    after_id: null,
  };
const selected = { ...p.ids, start_ms: p.day.starts[0] },
  offer = await p.call(p.first, "creation_review", selected);
const cmd = {
  ...selected,
  request_key: randomUUID(),
  review: offer.review,
  receipt_only: false,
};
const receipt = await p.call(p.first, "commit_creation", cmd);
async function capture() {
  const samples = [],
    rows = [];
  for (let iteration = 0; iteration < 6; iteration++) {
    const at = performance.now();
    for (const args of [
      { ...query, service: null, location: null },
      { ...query, location: null },
      query,
      { ...query, after_id: p.practitioner },
    ]) {
      const value = await p.call(p.first, "creation_choices", args);
      rows.push(value);
    }
    if (iteration) samples.push(Math.round(performance.now() - at));
  }
  const owner = await p.call(p.owner, "creation_choices", query);
  assert.ok(owner.some((x) => x.id === p.practitioner));
  const denied = async (user, args = query) => {
    const response = await rpc(user.access, "creation_choices", args);
    assert.equal(response.status, 403);
    return (await response.json()).code;
  };
  const controls = [
    await denied(p.assigned),
    await denied(p.foreign),
    await denied(p.first, { ...query, target: p.other }),
  ];
  sql(
    "begin isolation level serializable;update reserve.tenants set status='SETUP' where id='" +
      p.target +
      "';commit",
  );
  try {
    controls.push(await denied(p.first));
  } finally {
    sql(
      "begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='" +
        p.target +
        "';commit",
    );
  }
  withdrawClient(p.client);
  try {
    controls.push(await denied(p.first));
  } finally {
    approveClient(p.client);
  }
  return { samples, rows, controls, owner };
}
try {
  const before = await capture();
  const baseline = summary(),
    routines = JSON.parse(functions()),
    policies = security();
  const memberships = () =>
    sql(
      "select jsonb_agg(to_jsonb(m) order by roleid,member,grantor) from pg_auth_members m",
    );
  const roles = memberships();
  execFileSync(
    process.execPath,
    ["local/workspace/install-agenda.mjs", process.argv[2], stages[28]],
    { stdio: "inherit" },
  );
  assert.equal(memberships(), roles);
  assert.equal(summary(), baseline);
  const after = JSON.parse(functions()),
    changed = security();
  for (const [key, value] of Object.entries(routines))
    assert.deepEqual(after[key], value, key);
  const added = "reserve_internal.current_booking_tenants()";
  assert.deepEqual(
    Object.keys(after).filter((k) => !Object.hasOwn(routines, k)),
    [added],
  );
  const [owner, definer, config, acl] = after[added];
  assert.equal(owner, "postgres");
  assert.equal(definer, true);
  assert.deepEqual(config, ['search_path=""']);
  assert.deepEqual(Object.keys(acl).sort(), [
    "postgres",
    "reserve_booking_executor",
  ]);
  const expected = [
    "services",
    "locations",
    "staff_members",
    "eligibility_links",
  ].map((t) => "policy:reserve_internal." + t + ".operator_booking_read");
  assert.deepEqual(Object.keys(changed).sort(), Object.keys(policies).sort());
  for (const [key, prior] of Object.entries(policies)) {
    if (expected.includes(key)) {
      assert.deepEqual(changed[key].slice(0, 3), prior.slice(0, 3));
      assert.notEqual(changed[key][3], prior[3]);
      assert.equal(changed[key][4], prior[4]);
    } else assert.deepEqual(changed[key], prior, key);
  }
  assert.deepEqual(
    await p.call(p.first, "commit_creation", { ...cmd, receipt_only: true }),
    receipt,
  );
  const next = await capture();
  for (const field of ["rows", "controls", "owner"])
    assert.deepEqual(next[field], before[field]);
  console.log(
    "Verified live booking choices and four policy changes",
    JSON.stringify({
      tables: relations.length,
      routines: Object.keys(routines).length,
      results: before.rows.length,
      denyControls: before.controls.length,
      v58FourCallBatchesMs: before.samples,
      v59FourCallBatchesMs: next.samples,
    }),
  );
} finally {
  withdrawClient(p.client);
}
