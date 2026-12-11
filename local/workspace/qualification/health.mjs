import pg from "pg";
import { cpus, freemem, totalmem, platform } from "node:os";
import { performance } from "node:perf_hooks";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { setInterval, clearInterval } from "node:timers";
import process from "node:process";
import assert from "node:assert/strict";
import console from "node:console";
import { localDb } from "./admission.mjs";
import { request } from "../../practitioner-schedules/fixture.mjs";

const [stack, script, ...args] = process.argv.slice(2);
const project =
  localDb.port === 59422
    ? "reserve_m32_local"
    : localDb.port === 57022
      ? "reserve_m625_shift_final"
      : "reserve_m625_upgrade";
const containers = ["db", "auth", "rest", "kong"].map(
  (x) => "supabase_" + x + "_" + project,
);
const docker = (...args) =>
  execFileSync("docker", args, { encoding: "utf8", timeout: 12000 }).trim();
const inventory = () =>
  docker(
    "inspect",
    "--format",
    '{{.Config.Image}} {{.Image}} {{.State.Status}} {{with index .State "Health"}}{{.Status}}{{end}} {{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.RestartCount}}',
    ...containers,
  );
// A local db reset restarts Auth. Never measure during that startup period.
let original = inventory();
for (let i = 0; i < 45 && original.includes("starting"); i++) {
  await delay(1000);
  original = inventory();
}
assert.doesNotMatch(original, /unhealthy|starting|exited/);
assert.match(original, /postgres:17\.11\.0\.006 /);
assert.match(original, /postgrest:v16\.5 /);
assert.match(
  original,
  platform() === "linux" ? /gotrue:v2\.198\.0 / : /gotrue:v2\.197\.0 /,
);
console.log(
  "Host",
  platform(),
  cpus().length,
  cpus()[0].model,
  totalmem(),
  original,
);
const cpu = () =>
  cpus().reduce(
    ([idle, total], c) => [
      idle + c.times.idle,
      total + Object.values(c.times).reduce((a, b) => a + b, 0),
    ],
    [0, 0],
  );
let previous = cpu(),
  failures = 0,
  n = 0,
  running;
async function sample(phase) {
  const start = performance.now();
  const db = new pg.Client(localDb);
  db.on("error", () => {
    failures++;
  });
  const probe = async (path) => {
    const t = performance.now();
    const r = await request(path, {
      signal: globalThis.AbortSignal.timeout(5000),
    });
    await r.arrayBuffer();
    if (!r.ok) {
      failures++;
      return "HTTP " + r.status;
    }
    return Math.round(performance.now() - t);
  };
  const outcomes = await Promise.allSettled([
    probe("/auth/v1/health"),
    probe("/rest/v1/"),
    (async () => {
      try {
        await db.connect();
        const {
          rows: [row],
        } = await db.query(
          "select (select count(*) from pg_stat_activity where wait_event_type='Lock') locks,blks_read,blks_hit,xact_rollback,temp_bytes,pg_database_size(datname) bytes from pg_stat_database where datname=current_database()",
        );
        return { ...row, ms: Math.round(performance.now() - start) };
      } finally {
        await db.end();
      }
    })(),
  ]);
  const [auth, gateway, sql] = outcomes.map((x) => {
    if (x.status === "fulfilled") return x.value;
    failures++;
    return (
      x.reason?.cause?.code ??
      x.reason?.code ??
      (x.reason?.message?.includes("timeout") ? "timeout" : x.reason?.name)
    );
  });
  const current = cpu(),
    busy =
      1 - (current[0] - previous[0]) / Math.max(1, current[1] - previous[1]);
  previous = current;
  console.log(
    "Health",
    JSON.stringify({
      phase,
      n: n++,
      auth,
      gateway,
      sql,
      free: freemem(),
      cpu: +busy.toFixed(3),
    }),
  );
  if (phase !== "during" || n % 10 === 0) {
    assert.equal(inventory(), original, "container state or restart changed");
    console.log(
      "Resources",
      docker(
        "stats",
        "--no-stream",
        "--format",
        "{{.Name}} {{.CPUPerc}} {{.MemUsage}} {{.BlockIO}}",
        ...containers,
      ),
    );
  }
}
await sample("before");
assert.equal(failures, 0, "unstable baseline");
if (script) {
  const child = spawn(process.execPath, [script, stack, ...args], {
    stdio: "inherit",
  });
  const interval = setInterval(() => {
    if (!running)
      running = sample("during")
        .catch(() => {
          failures++;
        })
        .finally(() => {
          running = null;
        });
  }, 15000);
  const exit = await new Promise((resolve) => child.once("exit", resolve));
  clearInterval(interval);
  await running;
  await sample("after");
  assert.equal(exit, 0);
  assert.equal(failures, 0, "unhealthy measurement");
}
