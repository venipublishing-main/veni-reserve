import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import console from "node:console";
import pg from "pg";
import { instance, attempt, transact, localDb } from "./admission.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";
import {
  withdrawClient,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";

const p = await configurePractice();
enrollPractice(p);
const a = instance(),
  b = instance(),
  op = "commit_creation",
  db = new pg.Client(localDb);
await db.connect();
const tenant = uuid(p.target);
async function command(i) {
  const args = { ...p.ids, start_ms: p.day.starts[i] };
  const { review } = await p.call(p.first, "creation_review", args);
  return { ...args, review, request_key: randomUUID(), receipt_only: false };
}
async function block() {
  await db.query("begin");
  await db.query(
    "select pg_advisory_xact_lock(hashtextextended('reserve:dispatch:' || $1,0))",
    [tenant],
  );
}
async function waiting() {
  const end = performance.now() + 3000;
  while (performance.now() < end) {
    await db.query("select pg_stat_clear_snapshot()");
    const { rows } = await db.query(
      "select pid from pg_locks where locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
    );
    if (rows.length) return rows[0].pid;
    await delay(10);
  }
  throw Error("Expected shared admission wait");
}
try {
  const x = await command(0);
  const tabs = await Promise.all(
    [a, b].map((w) => transact(w, p.first, op, x)),
  );
  assert.equal(tabs[0].state, "committed");
  assert.deepEqual(tabs[0].receipt, tabs[1].receipt);
  const y = await command(3);
  const lost = await transact(a, p.first, op, y, { lose: true });
  assert.equal(lost.metrics.attempts[0].state, "uncertain");
  assert.equal(lost.state, "committed");
  await a.close();
  assert.deepEqual(
    (await attempt(null, p.first.access, op, { ...y, receipt_only: true }))
      .data,
    lost.receipt,
  );
  const z = await command(6);
  await block();
  const expired = await attempt(
    b,
    p.first.access,
    op,
    z,
    performance.now() + 150,
  );
  assert.equal(expired.state, "not_dispatched");
  await db.query("rollback");
  await delay(250);
  assert.equal(
    (await p.call(p.first, op, { ...z, receipt_only: true })).recorded,
    false,
  );
  await block();
  const interrupted = attempt(b, p.first.access, op, z);
  const pid = await waiting();
  // Only this test's own waiting backend in this disposable database.
  await db.query(
    "select pg_terminate_backend(pid) from pg_locks where pid=$1 and locktype='advisory' and not granted and pg_backend_pid()=any(pg_blocking_pids(pid))",
    [pid],
  );
  assert.equal((await interrupted).state, "not_dispatched");
  await db.query("rollback");
  const later = await command(9);
  await block();
  const stale = attempt(b, p.first.access, op, z);
  await waiting();
  await p.manage("save_dated_exception", {
    entry: randomUUID(),
    practitioner: null,
    location: p.location,
    on_date: p.date,
    opens: null,
    closes: null,
    expected: 0,
    cancel: false,
  });
  await db.query("rollback");
  const changed = await stale;
  assert.equal(changed.status, 409);
  assert.equal(
    (await p.call(p.first, op, { ...z, receipt_only: true })).recorded,
    false,
  );
  await block();
  const withdrawn = attempt(b, p.first.access, op, later);
  await waiting();
  // Independent administrative transaction commits before the writer is admitted.
  sql(
    "begin isolation level serializable;update reserve_internal.named_desk_envelopes e set first_membership=m.id from reserve.memberships m where m.tenant_id=e.tenant_id and m.user_id='" +
      uuid(p.owner.id) +
      "' and e.tenant_id='" +
      tenant +
      "';commit",
  );
  await db.query("rollback");
  const refused = await withdrawn;
  assert.equal(refused.status, 409);
  assert.equal(refused.data.message, "operating_envelope");
  assert.deepEqual(
    await p.call(p.first, op, { ...x, receipt_only: true }),
    tabs[0].receipt,
  );
  assert.equal(
    Number(
      sql(
        "select count(*) from reserve_internal.appointments where tenant_id='" +
          tenant +
          "'",
      ),
    ),
    2,
  );
  console.log(
    "PASS cross-pool duplicate tabs, lost reply, pool restart, original receipts, expiration, interrupted wait, concurrent configuration and committed seat withdrawal",
  );
} finally {
  await db.end();
  await b.close();
  withdrawClient(p.client);
}
