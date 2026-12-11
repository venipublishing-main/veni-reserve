import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import console from "node:console";
import process from "node:process";
import {
  signIn,
  authorize,
  withdrawClient,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";
import { instance, transact, attempt } from "./admission.mjs";

const count = Number(process.argv[3]),
  smoke = process.argv.includes("--smoke");
const practice = await configurePractice(count);
enrollPractice(practice);
const other = count === 5 ? await configurePractice() : null;
const workers = [instance(), instance()],
  seen = new Set(),
  logs = [],
  appointments = new Set();
const start = performance.now(),
  rounds = smoke ? 2 : 25;
let background = 0,
  errors = 0,
  stop = false;
const next = (ms) => delay(Math.max(0, start + ms - performance.now()));
const accounts = [practice.first, practice.second, practice.owner];
async function renew(p, a) {
  a.access = await authorize(p.client, await signIn(a));
}
async function demand() {
  if (!other) return;
  let last = performance.now();
  while (!stop) {
    try {
      if (performance.now() - last >= 180000) {
        await renew(other, other.first);
        last = performance.now();
      }
      const r = await attempt(null, other.first.access, "creation_day", {
        ...other.ids,
        on_date: other.date,
      });
      if (r.status !== 200 || !r.data.starts?.length) {
        errors++;
        console.log("Background failure", r.status, r.data.code, r.ms);
      }
      background++;
    } catch (e) {
      errors++;
      console.log("Demand", e.name, e.cause?.code);
    }
    await delay(2000);
  }
}
const load = demand();
async function read(user, op, input) {
  const res = await attempt(null, user.access, op, input);
  logs.push({
    op,
    status: res.status,
    total: res.ms,
    attempts: [{ rpc: res.rpc, code: res.data.code }],
  });
  assert.equal(res.status, 200, op + " " + res.status);
  return res.data;
}
const target = practice.target;
async function desk(i, wave, ready) {
  const account = accounts[i],
    practitioner = practice.staff[(wave * 2 + i) % count];
  const on_date = new Date(
    practice.day.starts[0] + (5 + Math.floor(wave / 4)) * 86400000,
  )
    .toISOString()
    .slice(0, 10);
  const ids = { ...practice.ids, practitioner };
  const begin = performance.now();
  await read(account, "workspace_context", { target });
  const day = await read(account, "creation_day", { ...ids, on_date });
  const selection = { ...ids, start_ms: day.starts[2 * (wave % 4)] };
  assert.ok(Number.isSafeInteger(selection.start_ms));
  const { review } = await read(account, "creation_review", selection);
  await ready();
  async function write(op, args) {
    const result = await transact(workers[i], account, op, {
      ...args,
      request_key: randomUUID(),
      receipt_only: false,
    });
    logs.push({ op, wave, i, ...result.metrics });
    assert.equal(
      result.state,
      "committed",
      op + " " + JSON.stringify(result.metrics),
    );
    return result.receipt;
  }
  const booking = uuid(
    (await write("commit_creation", { ...selection, review })).appointment_id,
  );
  assert.ok(!appointments.has(booking));
  appointments.add(booking);
  seen.add(practitioner);
  let expected = 1;
  for (const op of i
    ? ["cancel_scheduled_appointment"]
    : [
        "confirm_pending_appointment",
        "check_in_appointment",
        "start_service_appointment",
        "complete_service_appointment",
      ]) {
    const receipt = await write(op, {
      target,
      booking,
      expected,
      ...(i ? { reason: "OTHER" } : {}),
    });
    assert.equal(receipt.revision, ++expected);
  }
  console.log(
    "Desk",
    wave,
    i,
    "review through final receipt ms",
    Math.round(performance.now() - begin),
  );
}
try {
  for (let wave = 0; wave < rounds; wave++) {
    await next(wave * (smoke ? 5000 : 60000));
    if (wave && wave % 3 === 0)
      await Promise.all(accounts.map((a) => renew(practice, a)));
    const begin = logs.length;
    const barrier = Promise.withResolvers();
    let arrived = 0;
    const ready = () => {
      if (++arrived === 2) barrier.resolve();
      return barrier.promise;
    };
    const outcomes = await Promise.allSettled(
      [0, 1].map((i) =>
        desk(i, wave, ready).catch((e) => {
          barrier.resolve();
          throw e;
        }),
      ),
    );
    console.log("Wave", wave, JSON.stringify(logs.slice(begin)));
    for (const result of outcomes)
      if (result.status === "rejected") throw result.reason;
    if (wave % 3 === 0) {
      const state = await read(
        practice.owner,
        "practice_sources",
        practice.sources,
      );
      await read(practice.owner, "practice_sources", {
        ...practice.sources,
        expected: state.revision,
        operation_id: randomUUID(),
        requirements: practice.requirements,
      });
    }
  }
  if (!smoke) await next(rounds * 60000);
  const audit = JSON.parse(
    sql(`select jsonb_build_object(
    'historyGaps',count(*) filter(where a.revision<>(select count(distinct h.revision) from reserve_internal.appointment_history h where (h.tenant_id,h.appointment_id)=(a.tenant_id,a.id))),
    'outboxGaps',count(*) filter(where exists(select from generate_series(1,a.revision) n where not exists(select from reserve_internal.appointment_outbox o where (o.tenant_id,o.appointment_id,o.revision)=(a.tenant_id,a.id,n)))),
    'withoutOriginalKey',count(*) filter(where not exists(select from reserve_internal.operator_booking_requests r where (r.tenant_id,r.appointment_id)=(a.tenant_id,a.id))),
    'overlappingActive',count(*) filter(where reserve_internal.consumes_capacity(a.status) and exists(select from reserve_internal.appointments b
       where (b.tenant_id,b.staff_id)=(a.tenant_id,a.staff_id) and b.id<>a.id and b.occupied && a.occupied and reserve_internal.consumes_capacity(b.status))))
    from reserve_internal.appointments a where a.tenant_id='${uuid(practice.target)}'`),
  );
  const summary = {};
  for (const op of new Set(logs.map((x) => x.op))) {
    const rows = logs.filter((x) => x.op === op),
      attempts = rows.flatMap((x) => x.attempts);
    const p95 = (a) =>
      a
        .filter(Number.isFinite)
        .sort((a, b) => a - b)
        .at(Math.ceil(a.length * 0.95) - 1);
    summary[op] = {
      n: rows.length,
      attempts: attempts.length,
      rpc95: p95(attempts.map((x) => x.rpc)),
      wait95: p95(attempts.map((x) => x.wait)),
      return95: p95(rows.map((x) => x.returned)),
      logical95: p95(rows.map((x) => x.total)),
      max: Math.max(...rows.map((x) => x.total)),
    };
  }
  const persisted = Number(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        uuid(target) +
        "'",
    ),
  );
  console.log(
    "Desks",
    JSON.stringify({
      smoke,
      count,
      active: seen.size,
      rounds,
      elapsed: Math.round(performance.now() - start),
      background,
      errors,
      persisted,
      audit,
      summary,
    }),
  );
  assert.deepEqual(Object.values(audit), [0, 0, 0, 0]);
  assert.equal(persisted, 2 * rounds);
  assert.equal(appointments.size, persisted);
  assert.equal(logs.filter((x) => x.recorded).length, 7 * rounds);
  assert.equal(seen.size, Math.min(count, 2 * rounds));
  if (other) assert.ok(background > 0);
} finally {
  stop = true;
  await load;
  await Promise.all(workers.map((x) => x.close()));
  withdrawClient(practice.client);
  if (other) withdrawClient(other.client);
}
assert.equal(errors, 0);
