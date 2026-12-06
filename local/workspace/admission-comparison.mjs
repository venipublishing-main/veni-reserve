// Experimental single-process admission before PostgREST opens its SERIALIZABLE
// transaction. It introduces no deployed routing, locks, privileges or retries.
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { configurePractice } from "./practice-fixture.mjs";
import { enrollPractice } from "./pilot-enrollment.mjs";
import {
  rpc,
  withdrawClient,
  sql,
} from "../practitioner-schedules/fixture.mjs";

const p = await configurePractice();
enrollPractice(p);
const stats = { parallel: [], queued: [] };
const incidents = {};
let predecessor = null;
let admitted = 0;
async function bounded(work) {
  // Exactly two producers at this one practice. Never enqueue a third
  // operation, or send a delayed operation after the transport budget.
  if (admitted >= 2) return { ok: false, code: "queue_full" };
  admitted++;
  const since = performance.now(),
    prior = predecessor;
  let release;
  predecessor = new Promise((resolve) => {
    release = resolve;
  });
  try {
    if (prior) await prior;
    if (performance.now() - since >= 2000)
      return { ok: false, code: "admission_budget" };
    return await work();
  } finally {
    admitted--;
    release();
  }
}
async function observe(user, input) {
  const result = await rpc(user.access, "commit_creation", input);
  const body = await result.json();
  if (result.ok) {
    const receipt = await p.call(user, "commit_creation", {
      ...input,
      receipt_only: true,
    });
    assert.deepEqual(receipt, body);
    return { ok: true };
  }
  assert.deepEqual(
    await p.call(user, "commit_creation", { ...input, receipt_only: true }),
    { recorded: false },
  );
  return { ok: false, code: body.code };
}
try {
  // Alternate the order of the arms and use disjoint named slots. Each arm
  // retains two simultaneous intents and the same original-key receipt check.
  for (let pair = 0; pair < 6; pair++) {
    const date = new Date(
      Date.parse(p.date + "T12:00:00Z") + (pair + 1) * 86400000,
    )
      .toISOString()
      .slice(0, 10);
    for (const [slot, mode] of (pair % 2
      ? ["queued", "parallel"]
      : ["parallel", "queued"]
    ).entries()) {
      const jobs = await Promise.all(
        [p.first, p.second].map(async (user, i) => {
          const identity = { ...p.ids, practitioner: p.staff[i] };
          const day = await p.call(user, "creation_day", {
            ...identity,
            on_date: date,
          });
          const selected = { ...identity, start_ms: day.starts[slot * 4] };
          assert.ok(selected.start_ms);
          const offer = await p.call(user, "creation_review", selected);
          const input = {
            ...selected,
            review: offer.review,
            request_key: randomUUID(),
            receipt_only: false,
          };
          return async () => {
            const at = performance.now();
            const outcome =
              mode === "queued"
                ? await bounded(() => observe(user, input))
                : await observe(user, input);
            stats[mode].push({
              ms: Math.round(performance.now() - at),
              ...outcome,
            });
            if (!outcome.ok)
              incidents[mode + "/" + outcome.code] =
                (incidents[mode + "/" + outcome.code] ?? 0) + 1;
          };
        }),
      );
      await Promise.all(jobs.map((job) => job()));
    }
  }
  const recorded = Object.values(stats)
    .flat()
    .filter((x) => x.ok).length;
  assert.equal(
    Number(
      sql(
        "select count(*) from reserve_internal.appointments where tenant_id='" +
          p.target +
          "'",
      ),
    ),
    recorded,
  );
  console.log(
    "Bounded admission trial",
    JSON.stringify({ stats, incidents, recorded }),
  );
} finally {
  withdrawClient(p.client);
}
