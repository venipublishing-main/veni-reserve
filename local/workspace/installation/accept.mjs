import assert from "node:assert/strict";
import process from "node:process";
import { isolatedPool } from "./pool.mjs";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";

import {
  request,
  sql,
  uuid,
  rpc,
  withdrawClient,
  authorize,
  signIn,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { localDb } from "../qualification/admission.mjs";
import { install } from "./fixture.mjs";
const p = await configurePractice();
const pool =
  process.env.GITHUB_ACTIONS === "true" ? await isolatedPool() : null;
const { RESERVE_DESK_CREDENTIAL: secret } = install(p);
const op = "commit_creation",
  target = uuid(p.target);
const route = (token, name, body, headers = {}, signal, limited = false) =>
  (limited && pool
    ? (path, options) =>
        globalThis.fetch(pool.origin + path, { ...options, redirect: "manual" })
    : request)(
    (limited && pool ? "/rpc/reserve_" : "/rest/v1/rpc/reserve_") + name,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
        ...headers,
      },
      body: JSON.stringify(body),
      signal,
    },
  );
async function offer(account, i, staff = 0) {
  const selected = {
    ...p.ids,
    practitioner: p.staff[staff],
    start_ms: p.day.starts[i],
  };
  const { review } = await p.call(account, "creation_review", selected);
  return {
    ...selected,
    review,
    request_key: randomUUID(),
    receipt_only: false,
  };
}
function dispatch(
  account,
  cmd,
  {
    recovery = false,
    until = Date.now() + 5000,
    key = secret,
    name = op,
    limited = false,
  } = {},
) {
  return route(
    account.access,
    "desk_dispatch",
    {
      target,
      operation_key: cmd.request_key,
      command_name: name,
      deadline_ms: until,
      recovery,
    },
    { "X-Reserve-Installation": key },
    undefined,
    limited,
  );
}
async function admit(user, x, opts) {
  const res = await dispatch(user, x, opts);
  const data = await res.json();
  assert.equal(
    res.status,
    200,
    "Admission " + res.status + " " + data.code + " " + data.message,
  );
  return uuid(data.permit);
}
function write(account, input, permit, signal) {
  return route(
    account.access,
    op,
    input,
    { "X-Reserve-Permit": permit },
    signal,
  );
}
const lookup = (u, x) => p.call(u, op, { ...x, receipt_only: true });
const db = new pg.Client(localDb);
await db.connect();
async function waitFor(query) {
  for (let i = 0; i < 150; i++) {
    await db.query("select pg_stat_clear_snapshot()");
    const r = await db.query(query);
    if (r.rows.length) return r.rows[0].pid;
    await delay(12);
  }
  throw Error("Expected in-flight transaction");
}
try {
  assert.equal(
    sql(
      "select (not rolcanlogin and not rolsuper and not rolbypassrls and not rolcreaterole and not rolcreatedb) from pg_roles where rolname='reserve_dispatcher'",
    ),
    "t",
  );
  assert.equal(
    sql(`select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname in ('reserve','reserve_internal','auth') and c.relkind in ('r','p') and c.relname not in ('desk_gateway','desk_installations','desk_permits','desk_retirements')
 and (has_any_column_privilege('reserve_dispatcher',c.oid,'SELECT,INSERT,UPDATE,REFERENCES') or has_table_privilege('reserve_dispatcher',c.oid,'DELETE,TRUNCATE'))`),
    "0",
  );
  assert.equal(
    sql(
      "select has_function_privilege('reserve_dispatcher','public.reserve_commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean)','execute')",
    ),
    "f",
  );
  assert.equal(
    sql(`select has_schema_privilege('reserve_dispatcher','reserve_internal','CREATE')
    or has_schema_privilege('reserve_dispatcher','public','CREATE')
    or exists(select from pg_auth_members where member='reserve_dispatcher'::regrole)`),
    "f",
  );
  // Include sibling schemas and column-level grants. Ordinary database roles
  // share PUBLIC rights. The dispatcher may add only its coordination authority.
  assert.equal(
    sql(`select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('reserve','reserve_internal','auth','performance','performance_internal','arcana','veni_account_entitlements','veni_account_session')
    and c.relkind in ('r','p','v','m') and not (n.nspname='reserve_internal' and
      c.relname in ('desk_gateway','desk_installations','desk_permits','desk_retirements'))
    and has_schema_privilege('reserve_dispatcher',n.oid,'USAGE') and (
      has_any_column_privilege('reserve_dispatcher',c.oid,'SELECT,INSERT,UPDATE,REFERENCES') or
      has_table_privilege('reserve_dispatcher',c.oid,'DELETE,TRUNCATE'))`),
    "0",
  );
  const granted =
    sql(`select n.nspname||'.'||p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname not in ('pg_catalog','information_schema') and has_schema_privilege('reserve_dispatcher',n.oid,'USAGE')
    and has_function_privilege('reserve_dispatcher',p.oid,'EXECUTE')
    and not exists(select from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
      where a.grantee=0 and a.privilege_type='EXECUTE') order by 1`).split(
      /\r?\n/,
    );
  assert.deepEqual(granted, [
    "public.reserve_desk_dispatch",
    "reserve_internal.consume_desk_permit",
    "reserve_internal.desk_subject",
    "reserve_internal.permitted_named_desk",
  ]);
  const x = await offer(p.first, 0),
    y = await offer(p.second, 0, 1);
  assert.equal((await rpc(p.first.access, op, x)).status, 403);
  for (const user of [p.owner, p.assigned, p.foreign])
    assert.equal((await dispatch(user, x)).status, 403);
  assert.equal((await dispatch(p.first, x, { key: "invalid" })).status, 403);
  assert.equal(
    (await dispatch(p.first, x, { until: Date.now() - 500 })).status,
    503,
  );
  const delayedDeadline = Date.now() + 4500;
  assert.equal(
    (await dispatch(p.first, x, { until: Date.now() + 60_000 })).status,
    503,
  );
  assert.equal(
    (await dispatch(p.first, x, { recovery: true, until: Date.now() + 900 }))
      .status,
    200,
  );
  assert.equal(
    (await dispatch(p.first, x, { until: delayedDeadline })).status,
    503,
  );
  const first = await admit(p.first, x);
  const waiting = await dispatch(p.second, y, { until: Date.now() + 300 });
  assert.equal(waiting.status, 503);
  assert.equal((await waiting.json()).message, "dispatch_expired");
  assert.equal((await dispatch(p.first, x)).status, 503);
  assert.equal((await write(p.second, x, first)).status, 403);
  const alternate = {
    access: await authorize(p.client, await signIn(p.first)),
  };
  assert.equal((await write(alternate, x, first)).status, 403);
  assert.equal(
    (await write(p.first, { ...x, request_key: randomUUID() }, first)).status,
    403,
  );
  assert.equal((await dispatch(p.first, x, { recovery: true })).status, 200);
  assert.equal((await write(p.first, x, first)).status, 403);
  assert.deepEqual(await lookup(p.first, x), { recorded: false });
  console.log(
    "PASS coordinator ACL, direct RPC denial, operator, session, tenant and key isolation, expiry and retirement",
  );
  const permit = await admit(p.first, x, { limited: true });
  await db.query(
    "begin;select generation from reserve_internal.operator_booking_gates where tenant_id='" +
      target +
      "' for update",
  );
  const disconnect = new globalThis.AbortController();
  const inFlight = write(p.first, x, permit, disconnect.signal).catch(
    () => null,
  );
  await waitFor(
    "select pid from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid)) and query ilike '%reserve_commit_creation%'",
  );
  // The authoritative request is genuinely in PostgreSQL. Interrupt the other
  // in-flight guard connection only, then lose the original caller transport.
  const guard = dispatch(p.second, y, { limited: true }).catch(() => null);
  const waiter = await waitFor(
    "select pid from pg_stat_activity where pid<>pg_backend_pid() and state='active' and wait_event='PgSleep' and query ilike '%reserve_desk_dispatch%'",
  );
  if (pool) {
    const addr = await db.query(
      "select client_addr=$2::inet as isolated from pg_stat_activity where pid=$1",
      [waiter, pool.address],
    );
    assert.equal(addr.rows[0].isolated, true);
    const exhausted = await dispatch(p.first, x, { limited: true });
    assert.equal((await exhausted.json()).code, "PGRST003");
    console.log(
      "PASS one-connection PostgREST saturation with bounded acquisition failure",
    );
  }
  assert.equal(
    (
      await db.query(
        "select pg_terminate_backend(pid) as killed from pg_stat_activity where pid=$1 and query ilike '%reserve_desk_dispatch%' and state='active'",
        [waiter],
      )
    ).rows[0]?.killed,
    true,
  );
  assert.equal((await guard)?.ok ?? false, false);
  assert.equal((await dispatch(p.first, x, { recovery: true })).ok, false);
  // Close through the deployment control plane while the admitted writer is
  // still in PostgreSQL. Its original intent must settle before a retry.
  sql(
    "update reserve_internal.desk_installations set accepting=false where tenant='" +
      target +
      "'",
  );
  assert.equal((await dispatch(p.second, y)).status, 403);
  disconnect.abort();
  await db.query("rollback");
  await inFlight;
  let settled = false;
  const limit = Date.now() + 15000; // Three independent recovery windows, never another dispatch.
  while (Date.now() < limit) {
    await delay(150);
    if ((await dispatch(p.first, x, { recovery: true })).status === 200) {
      settled = true;
      break;
    }
  }
  assert.ok(
    settled,
    "original transaction must terminate before negative lookup",
  );
  const after = await lookup(p.first, x);
  sql(
    "update reserve_internal.desk_installations set accepting=true where tenant='" +
      target +
      "'",
  );
  if (after.recorded === false) {
    // Cancellation at the gateway can abort SQL. The old permit has now
    // been retired and only the identical intent can be offered again.
    assert.equal((await write(p.first, x, permit)).status, 403);
    assert.equal(
      (await write(p.first, x, await admit(p.first, x))).status,
      200,
    );
  }
  const original = await lookup(p.first, x);
  uuid(original.appointment_id);
  const confirmation = {
    target,
    booking: original.appointment_id,
    expected: 1,
    request_key: randomUUID(),
    receipt_only: false,
  };
  const confirm = (proof) =>
    route(p.first.access, "confirm_pending_appointment", confirmation, {
      "X-Reserve-Permit": proof,
    });
  assert.equal((await confirm("absent")).status, 403);
  const wrongCommand = await admit(p.first, confirmation);
  assert.equal((await confirm(wrongCommand)).status, 403);
  assert.equal(
    (await dispatch(p.first, confirmation, { recovery: true })).status,
    200,
  );
  assert.equal(
    sql(
      "select revision from reserve_internal.appointments where id='" +
        uuid(original.appointment_id) +
        "'",
    ),
    "1",
  );
  console.log(
    "PASS live queued expiry, direct lifecycle denial and wrong-command proof isolation",
  );
  const again = await admit(p.first, x);
  const replay = await write(p.first, x, again);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), original);
  assert.equal((await write(p.first, x, again)).status, 403);
  console.log(
    "PASS live guard connection loss, busy receipt fence, caller interruption, restart recovery and duplicate key",
  );
  if (pool) {
    let recovered = false;
    for (let i = 0; i < 4 && !recovered; i++) {
      const r = await dispatch(p.first, x, {
        limited: true,
        recovery: true,
      }).catch(() => null);
      recovered = r?.status === 200;
      if (!recovered) await delay(300);
    }
    assert.ok(recovered, "isolated connection must be replaced");
  }
  const a = await offer(p.first, 3);
  const busy = await admit(p.first, a);
  const other = admit(p.second, y);
  await delay(50);
  const tabs = await Promise.all([1, 2, 3, 4].map(() => dispatch(p.first, a)));
  assert.ok(tabs.every((r) => r.status === 503));
  assert.equal((await write(p.first, a, busy)).status, 200);
  const authorized = await other;
  assert.equal((await write(p.second, y, authorized)).status, 200);
  // Deliberately discard the committed response. Reconnect solely by receipt.
  assert.equal((await dispatch(p.second, y, { recovery: true })).status, 200);
  uuid((await lookup(p.second, y)).appointment_id);
  const z = await offer(p.first, 6);
  const stale = await admit(p.first, z);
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
  assert.equal((await write(p.first, z, stale)).status, 409);
  await dispatch(p.first, z, { recovery: true });
  const paused = await admit(p.first, z);
  sql(
    "update reserve_internal.desk_installations set accepting=false where tenant='" +
      target +
      "'",
  );
  assert.equal((await write(p.first, z, paused)).status, 403);
  assert.equal((await dispatch(p.first, z)).status, 403);
  assert.equal((await dispatch(p.first, x, { recovery: true })).status, 200);
  assert.deepEqual(await lookup(p.first, x), original);
  assert.equal(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        target +
        "'",
    ),
    "3",
  );
  sql(
    "update reserve_internal.desk_installations set accepting=true where tenant='" +
      target +
      "'",
  );
  assert.equal((await write(p.first, z, paused)).status, 403);
  assert.equal((await dispatch(p.first, z, { recovery: true })).status, 200);
  const beforeWithdrawal = await admit(p.first, z);
  withdrawClient(p.client);
  assert.equal((await write(p.first, z, beforeWithdrawal)).status, 403);
  assert.equal((await dispatch(p.first, x, { recovery: true })).status, 403);
  console.log(
    "PASS four refused same-seat tabs, independent peer, lost response, stale review, rollback receipt, withdrawal",
  );
} finally {
  pool?.close();
  await db.end();
  withdrawClient(p.client);
}
