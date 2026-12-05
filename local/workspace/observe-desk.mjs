// Bounded observer for the local desk rehearsal. Never collect SQL text or request payloads.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpus, freemem, totalmem } from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import console from "node:console";
import { sql, localProvider } from "../practitioner-schedules/fixture.mjs";

assert.equal(localProvider.origin, "http://127.0.0.1:56621");
const count = Number(process.argv[3] ?? 30);
assert.ok(Number.isInteger(count) && count > 0 && count <= 5760);
const clock = () =>
  cpus()
    .map((c) => c.times)
    .reduce(
      (t, c) => [
        t[0] + c.idle,
        t[1] + Object.values(c).reduce((a, b) => a + b, 0),
      ],
      [0, 0],
    );
let last = clock();
for (let i = 0; i < count; i++) {
  const started = performance.now();
  const database = JSON.parse(
    sql(
      `select json_build_object('connections',numbackends,'dbDeadlocks',deadlocks,'commits',xact_commit,'rollbacks',xact_rollback,'blocksRead',blks_read,'tempBytes',temp_bytes,'lockWaiters',(select count(*) from pg_stat_activity where datname=current_database() and wait_event_type='Lock')) from pg_stat_database where datname=current_database()`,
    ),
  );
  const cpu = clock();
  const blockIO = execFileSync(
    "docker",
    [
      "stats",
      "--no-stream",
      "--format",
      "{{.BlockIO}}",
      "supabase_db_reserve_m624_ops",
    ],
    { encoding: "utf8" },
  ).trim();
  console.log(
    JSON.stringify({
      utc: new Date().toISOString(),
      cpuBusyFraction: 1 - (cpu[0] - last[0]) / Math.max(1, cpu[1] - last[1]),
      hostFreeMiB: Math.round(freemem() / 1048576),
      hostTotalMiB: Math.round(totalmem() / 1048576),
      blockIO,
      database,
      observerMs: Math.round(performance.now() - started),
    }),
  );
  last = cpu;
  if (i + 1 < count) await delay(5000);
}
