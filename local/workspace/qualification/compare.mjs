import pg from "pg";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import {
  sql,
  uuid,
  withdrawClient,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";
import { instance, localDb, transact, attempt } from "./admission.mjs";

const arm = process.argv[3];
assert.ok(["v56", "v57", "v59", "shared", "guard"].includes(arm));
const version = Number(
  sql("select count(*) from supabase_migrations.schema_migrations"),
);
assert.equal(version, Number(arm.slice(1)) || 59);
const p = await configurePractice();
if (["shared", "guard"].includes(arm)) enrollPractice(p);
const workers = [instance(), instance()],
  db = new pg.Client(localDb);
await db.connect();
const tenant = uuid(p.target);
const scopes = new Map();
let busy = false,
  gatePeak = 0,
  peak = 0,
  blocked = 0,
  observations = 0;
async function sample() {
  const { rows } = await db.query(`with writers as materialized (
   select pid,cardinality(pg_blocking_pids(pid))>0 blocked from pg_stat_activity
   where state='active' and pid<>pg_backend_pid() and query ilike '%reserve_commit_creation%')
   select w.pid,w.blocked,c.relname,c.relkind,l.locktype,l.page,
     exists(select from pg_locks g where g.pid=w.pid and g.relation='reserve_internal.operator_booking_gates'::regclass
       and g.mode in ('RowShareLock','RowExclusiveLock')) as at_gate
   from writers w left join pg_locks l on l.pid=w.pid and l.mode='SIReadLock'
   left join pg_class c on c.oid=l.relation`);
  gatePeak = Math.max(
    gatePeak,
    new Set(rows.filter((x) => x.at_gate).map((x) => x.pid)).size,
  );
  peak = Math.max(peak, new Set(rows.map((x) => x.pid)).size);
  blocked = Math.max(
    blocked,
    new Set(rows.filter((x) => x.blocked).map((x) => x.pid)).size,
  );
  for (const x of rows) {
    if (!x.relname) continue;
    const key = [x.relname, x.relkind, x.locktype, x.page ?? "-"].join("/");
    if (!scopes.has(key)) scopes.set(key, new Set());
    scopes.get(key).add(x.pid);
  }
  observations++;
}
async function observe() {
  while (busy) {
    await sample();
    await delay(12);
  }
}
const command = async (i, batch) => {
  const account = i % 2 ? p.second : p.first;
  const selection = {
    ...p.ids,
    practitioner: p.staff[i % 2],
    start_ms: p.day.starts[2 * Math.floor(i / 2)] + (batch + 3) * 86400000,
  };
  const { review } = await p.call(account, "creation_review", selection);
  return {
    account,
    input: {
      ...selection,
      review,
      request_key: randomUUID(),
      receipt_only: false,
    },
  };
};
let recorded = 0;
try {
  for (const [name, where] of Object.entries({
    occupancy:
      "staff_id='" +
      uuid(p.practitioner) +
      "' and reserve_internal.consumes_capacity(status) and occupied && int8range(" +
      p.day.starts[0] +
      "," +
      (p.day.starts[0] + 1800000) +
      ",'[)')",
    receipts: "actor_user_id='" + uuid(p.first.id) + "'",
    outbox: "true",
    generation: "true",
    membership: "user_id='" + uuid(p.first.id) + "'",
  })) {
    const table = {
      occupancy: "reserve_internal.appointments",
      receipts: "reserve_internal.operator_booking_requests",
      outbox: "reserve_internal.appointment_outbox",
      generation: "reserve_internal.operator_booking_gates",
      membership: "reserve.memberships",
    }[name];
    const { rows } = await db.query(
      "explain(analyze,buffers,format json) select 1 from " +
        table +
        " where tenant_id='" +
        tenant +
        "' and " +
        where,
    );
    const plan = rows[0]["QUERY PLAN"][0].Plan;
    console.log(
      "Plan",
      arm,
      name,
      plan["Node Type"],
      plan["Index Name"] ?? plan.Plans?.[0]?.["Index Name"],
      plan["Shared Hit Blocks"],
      plan["Shared Read Blocks"],
    );
  }
  for (const [index, width] of [1, 2, 10].entries()) {
    gatePeak = peak = blocked = observations = 0;
    scopes.clear();
    const all = [];
    for (let round = 0; round < 5; round++) {
      const jobs = [];
      for (let i = 0; i < width; i++)
        jobs.push(await command(i, index * 5 + round));
      const started = Date.now();
      busy = true;
      const capture = observe();
      const results = await Promise.all(
        jobs.map(({ account, input }, i) =>
          transact(
            arm === "guard" ? workers[(i + round) % 2] : null,
            account,
            "commit_creation",
            input,
          ),
        ),
      ).finally(() => {
        busy = false;
      });
      await capture;
      // Keep overloaded controls observable. A negative receipt during a
      // timeout is provisional. Only probe again, never replay an uncertain write.
      if (results.some((x) => x.state === "uncertain")) {
        const limit = Date.now() + 30000;
        for (;;) {
          const { rows } = await db.query(
            "select count(*)::int n from pg_stat_activity where pid<>pg_backend_pid() and state='active' and query ilike '%reserve_commit_creation%'",
          );
          if (!rows[0].n || Date.now() > limit) break;
          await delay(100);
        }
        await Promise.all(
          results.map(async (x, i) => {
            if (x.state !== "uncertain") return;
            const probe = await attempt(
              null,
              jobs[i].account.access,
              "commit_creation",
              { ...jobs[i].input, receipt_only: true },
            );
            x.metrics.lateProbe = probe.status;
            x.metrics.total = Date.now() - started;
            if (probe.status === 200 && probe.data.appointment_id) {
              x.receipt = probe.data;
              x.state = x.metrics.state = "committed";
              x.metrics.recorded = true;
            }
          }),
        );
      }
      const metrics = results.map((x) => x.metrics);
      console.log("Batch", arm, width, round, JSON.stringify(metrics));
      for (const result of results) {
        if (result.receipt) {
          uuid(result.receipt.appointment_id);
          recorded++;
        }
      }
      if (round > 0) all.push(...metrics);
    }
    const p95 = (a) => a.sort((a, b) => a - b)[Math.ceil(a.length * 0.95) - 1];
    const attempts = all.flatMap((x) => x.attempts);
    console.log(
      "Comparison",
      JSON.stringify({
        arm,
        width,
        n: all.length,
        committed: all.filter((x) => x.recorded).length,
        uncertain: all.filter((x) => x.state === "uncertain").length,
        refused: all.filter((x) => x.state === "not_dispatched").length,
        errors: attempts.filter((x) => x.code).map((x) => x.code),
        peak,
        gatePeak,
        blocked,
        observations,
        attempt95: p95(attempts.map((x) => x.rpc).filter(Number.isFinite)),
        return95: p95(all.map((x) => x.returned)),
        logical95: p95(all.map((x) => x.total)),
      }),
    );
    console.log(
      "Shared predicate scopes",
      JSON.stringify(
        [...scopes]
          .filter(([, pids]) => pids.size > 1)
          .map(([k]) => k)
          .sort(),
      ),
    );
  }
  assert.equal(
    Number(
      sql(
        "select count(*) from reserve_internal.appointments where tenant_id='" +
          tenant +
          "'",
      ),
    ),
    recorded,
  );
} finally {
  await Promise.all([db.end(), ...workers.map((x) => x.close())]);
  withdrawClient(p.client);
}
