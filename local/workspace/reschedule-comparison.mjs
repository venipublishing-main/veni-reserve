// Run each version on a freshly reset, disposable fixture.mjs loopback project.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  at,
  committed,
  fixedCommitClock,
  withEngine,
} from "../practitioner-schedules/engine-fixture.mjs";
import { ok, rpc, sql } from "../practitioner-schedules/fixture.mjs";

const version = Number(process.argv[3]);
assert.ok([43, 44].includes(version));
assert.equal(
  Number(sql("select count(*) from supabase_migrations.schema_migrations")),
  version,
);
assert.equal(
  sql("select count(*) from reserve_internal.appointments"),
  "0",
  "Fresh database required",
);
const connection = {
  host: "127.0.0.1",
  port: 59422,
  user: "postgres",
  password: "postgres",
  database: "postgres",
};
const samples = 30,
  warmups = 2;

async function profile(mode, concurrent) {
  await withEngine(async (f) =>
    fixedCommitClock(async () => {
      const first = await f.add(),
        second = await f.add();
      const book = async (person, n) =>
        committed(await f.create(f.proposal(at(n), person))).appointment_id;
      const id = await book(first, 1),
        background = await book(second, 2);
      const { target, token } = f;
      const session = new pg.Client(connection);
      await session.connect();
      const measurements = new Map();
      const serviceDay = (booking, expected, date) =>
        rpc(token, "appointment_move_day", {
          target,
          booking,
          expected,
          on_date: date,
        }).then(ok);
      const work = async (name, i, fn) => {
        const companion = concurrent
          ? serviceDay(background, 1, "2026-11-02")
          : null;
        const begin = performance.now();
        const value = await fn();
        const elapsed = performance.now() - begin;
        await companion;
        if (!measurements.has(name)) measurements.set(name, []);
        if (i >= warmups) measurements.get(name).push(elapsed);
        return value;
      };
      try {
        const claims = Buffer.from(token.split(".")[1], "base64url").toString();
        for (let i = 0; i < warmups + samples; i++) {
          const revision = i + 1,
            person = i % 2 ? first : second;
          const stamp = mode === "time-only" ? at(1, i % 2 ? 9 : 10) : at(1);
          await session.query("begin isolation level serializable");
          try {
            // The lookup exercises base authority plus one indexed miss. Check proposal capabilities separately in the same statement.
            await session.query("set local role authenticated");
            await session.query(
              "select set_config('request.jwt.claims',$1,true)",
              [claims],
            );
            await work("authorization SQL", i, async () => {
              const result = await session.query(
                "select public.reserve_move_scheduled_appointment($1,$3,1,$4,$5,$6,$7,$8,$9,true) as miss, (reserve_internal.has_capability($1,'availability.read_all') or reserve_internal.has_capability($1,'availability.manage_all')) as availability, (not $2::boolean or reserve_internal.has_capability($1,'staff.read')) as roster",
                [
                  target,
                  mode !== "time-only",
                  id,
                  randomUUID(),
                  f.service,
                  f.location,
                  first,
                  at(1),
                  "0".repeat(64),
                ],
              );
              assert.deepEqual(result.rows[0].miss, { recorded: false });
              assert.ok(result.rows[0].availability && result.rows[0].roster);
            });
          } finally {
            await session.query("rollback");
          }
          if (mode !== "time-only") {
            const roster = await work("roster HTTP", i, () =>
              rpc(token, "move_practitioners", {
                target,
                booking: id,
                expected: revision,
              }).then(ok),
            );
            assert.ok(roster.practitioners.some((p) => p.id === person));
          }
          const proposal = await work("day HTTP", i, () =>
            mode === "time-only"
              ? serviceDay(id, revision, "2026-11-01")
              : rpc(token, "named_move_day", {
                  target,
                  booking: id,
                  expected: revision,
                  on_date: "2026-11-01",
                  destination: person,
                }).then(ok),
          );
          assert.ok(proposal.starts.includes(stamp));
          const args = {
            target,
            booking: id,
            expected: revision,
            request_key: randomUUID(),
            service: f.service,
            location: f.location,
            practitioner: proposal.practitioner,
            start_ms: stamp,
            review: proposal.review,
            receipt_only: false,
          };
          const commit = () =>
            rpc(token, "move_scheduled_appointment", args).then(ok);
          const receipt = await work("commit HTTP", i, async () => {
            if (mode !== "fence") return commit();
            await session.query("begin");
            try {
              await session.query(
                "select generation from reserve_internal.operator_booking_gates where tenant_id=$1 for update",
                [target],
              );
              const pending = commit().then(
                (value) => ({ value }),
                (error) => ({ error }),
              );
              const deadline = performance.now() + 10000;
              let observed = false;
              while (performance.now() < deadline) {
                const q = await session.query(
                  "select exists(select from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))) as blocked",
                );
                if (q.rows[0].blocked) {
                  observed = true;
                  break;
                }
                await delay(10);
              }
              if (observed) await delay(100);
              await session.query("commit");
              const result = await pending;
              if (result.error) throw result.error;
              assert.ok(
                observed,
                "M4 writer must actually wait on the tenant fence",
              );
              return result.value;
            } catch (error) {
              await session.query("rollback");
              throw error;
            }
          });
          assert.equal(receipt.revision, revision + 1);
        }
        for (const [name, values] of measurements) {
          const ms = values.sort((a, b) => a - b);
          console.log(
            "Authority comparison",
            JSON.stringify({
              version,
              mode,
              concurrent,
              name,
              warmups,
              samples: ms.length,
              median: ms[14],
              p95: ms[28],
              max: ms[29],
            }),
          );
        }
      } finally {
        await session.end();
      }
    }),
  );
}
for (const concurrent of [false, true]) await profile("time-only", concurrent);
if (version === 44) {
  for (const concurrent of [false, true]) await profile("named", concurrent);
  await profile("fence", false);
}
