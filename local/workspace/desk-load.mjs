// Current reviewed writer. Keep the historical M4 replay separate.
import assert from "node:assert/strict";
import console from "node:console";
import { performance } from "node:perf_hooks";
export async function loadDesk({ users, staff, starts, command, commit }) {
  const batches = [];
  let recorded = 0;
  for (let i = 0; i < 5; i++) {
    const jobs = [];
    for (let j = 0; j < 10; j++) {
      const u = users[j % 2],
        at = starts[Math.floor(j / 2) * 2] + (i + 6) * 86400000;
      const input = await command(u, staff[j % 2], at);
      jobs.push({ u, input });
    }
    const start = performance.now();
    const outcomes = await Promise.all(
      jobs.map(({ u, input }) => commit(u, input)),
    );
    const elapsed = performance.now() - start;
    const failures = {},
      times = outcomes.map((x) => x.ms).sort((a, b) => a - b);
    for (const [j, x] of outcomes.entries()) {
      // Reconcile every response against exactly the command that was submitted.
      const probe = await commit(jobs[j].u, {
        ...jobs[j].input,
        receipt_only: true,
      });
      if (probe.data.appointment_id) {
        if (x.status === 200) assert.deepEqual(probe.data, x.data);
        recorded++;
      } else {
        assert.equal(probe.data.recorded, false);
        assert.ok(x.status !== 200);
        const kind = ["40001", "40P01", "57014", "PT503", "PT409"].includes(
          x.data.code,
        )
          ? x.data.code
          : "http_" + x.status;
        failures[kind] = (failures[kind] ?? 0) + 1;
      }
    }
    const committed = 10 - Object.values(failures).reduce((a, b) => a + b, 0);
    const row = {
      batch: i,
      warmup: i === 0,
      elapsedMs: Math.round(elapsed),
      committed,
      failures,
      p50: times[4],
      p95: times[9],
      max: times[9],
      attemptRetries: outcomes.reduce((n, x) => n + x.retries, 0),
      commitsPerSecond: +((1000 * committed) / elapsed).toFixed(2),
    };
    batches.push(row);
    console.log("Reviewed desk batch", JSON.stringify(row));
  }
  assert.equal(batches.slice(1).length * 10, 40);
  return recorded;
}
