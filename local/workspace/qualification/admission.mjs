// Disposable loopback coordinator. No table access or operator token on the lock connection.
// The existing RPC runs separately, with its own fresh serializable snapshot.
import pg from "pg";
import { randomUUID } from "node:crypto";
import { URL } from "node:url";
import { performance } from "node:perf_hooks";
import { setTimeout, clearTimeout } from "node:timers";
import assert from "node:assert/strict";
import {
  localProvider,
  request,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";

const endpoint = new URL(localProvider.transportOrigin);
assert.match(endpoint.origin, /^http:\/\/127\.0\.0\.[12]:(59421|57021|57121)$/);
export const localDb = {
  host: endpoint.hostname,
  port: Number(endpoint.port) + 1,
  database: "postgres",
  user: "postgres",
  password: "postgres",
  connectionTimeoutMillis: 1500,
  application_name: "reserve-qualification",
  query_timeout: 5000,
};

export const writes = new Set([
  "commit_creation",
  "commit_assisted_creation",
  "confirm_pending_appointment",
  "check_in_appointment",
  "start_service_appointment",
  "complete_service_appointment",
  "cancel_scheduled_appointment",
  "move_scheduled_appointment",
  "mark_no_show",
]);

export function instance() {
  const pool = new pg.Pool({ ...localDb, max: 6, idleTimeoutMillis: 8000 });
  pool.on("error", () => {}); // idle disconnects evict the client
  let active = 0;
  async function enter(target, deadline, dispatch, trace) {
    uuid(target);
    if (active >= 6) return refused("instance_capacity");
    active++;
    let db,
      expired = false,
      timer,
      broken = false;
    const lost = () => {
      broken = true;
    };
    function refused(code) {
      return { state: "not_dispatched", status: 503, data: { code } };
    }
    async function guard() {
      try {
        db = await pool.connect();
        db.on("error", lost);
        if (expired) return refused("expired");
        await db.query(
          "begin read only; set local role anon; set local idle_in_transaction_session_timeout='6s'; set local statement_timeout='5s'",
        );
        // Four holders, including the one dispatching. Slot locks and the
        // blocking tenant lock use disjoint PostgreSQL advisory key spaces.
        let slot = false;
        for (let i = 0; i < 4 && !expired; i++) {
          const result = await db.query(
            "select pg_try_advisory_xact_lock(hashtext('reserve:slot:' || $1),$2::int) as admitted",
            [target, i],
          );
          if (result.rows[0].admitted) {
            slot = true;
            break;
          }
        }
        if (!slot) return refused("tenant_capacity");
        const left = Math.floor(deadline - performance.now());
        if (left <= 0 || expired) return refused("expired");
        await db.query("select set_config('lock_timeout',$1,true)", [
          left + "ms",
        ]);
        await db.query(
          "select pg_advisory_xact_lock(hashtextextended('reserve:dispatch:' || $1,0))",
          [target],
        );
        if (broken || expired || performance.now() >= deadline)
          return refused("expired");
        return await dispatch();
      } catch {
        broken = true;
        return trace.dispatched
          ? { state: "uncertain", status: 0, data: {} }
          : refused("guard_unavailable");
      } finally {
        if (db) {
          if (!broken) await db.query("rollback").catch(lost);
          db.off("error", lost);
          db.release(broken);
        }
        active--;
      }
    }
    try {
      const ms = deadline - performance.now();
      if (ms <= 0) {
        active--;
        return refused("expired");
      }
      return await Promise.race([
        guard(),
        new Promise((resolve) => {
          timer = setTimeout(() => {
            expired = true;
            resolve(
              trace.dispatched
                ? { state: "uncertain", status: 0, data: {} }
                : refused("expired"),
            );
          }, ms);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  return { enter, close: () => pool.end() };
}

export async function attempt(
  worker,
  token,
  op,
  body,
  deadline = performance.now() + 5000,
  signal,
) {
  const start = performance.now(),
    trace = { dispatched: false, correlation: randomUUID() },
    encoded = JSON.stringify(body);
  const write = writes.has(op) && body.receipt_only !== true;
  if (write) {
    uuid(body.target);
    uuid(body.request_key);
  }
  async function dispatch() {
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1 || signal?.aborted)
      return {
        state: "not_dispatched",
        status: 503,
        data: { code: "expired" },
      };
    const timeout = globalThis.AbortSignal.timeout(remaining);
    trace.wait = Math.round(performance.now() - start);
    trace.dispatched = true;
    const sent = performance.now();
    try {
      const res = await request("/rest/v1/rpc/reserve_" + op, {
        method: "POST",
        body: encoded,
        headers: {
          Authorization: "Bearer " + token,
          "X-Reserve-Request": trace.correlation,
          "Content-Type": "application/json",
        },
        signal: signal
          ? globalThis.AbortSignal.any([timeout, signal])
          : timeout,
      });
      const data = await res.json();
      const state = res.ok
        ? write
          ? "committed"
          : "read"
        : res.status < 500 || ["40001", "40P01", "57014"].includes(data.code)
          ? "rejected"
          : "uncertain";
      return { state, status: res.status, data };
    } catch (error) {
      return {
        state: "uncertain",
        status: 0,
        data: {
          code: timeout.aborted
            ? "deadline"
            : (error.cause?.code ?? "transport"),
        },
      };
    } finally {
      trace.rpc = Math.round(performance.now() - sent);
    }
  }
  const result =
    worker && write
      ? await worker.enter(body.target, deadline, dispatch, trace)
      : await dispatch();
  return { ...result, ...trace, ms: Math.round(performance.now() - start) };
}

// No retry after uncertain dispatch, even if an immediate probe is negative.
// A definitive SQL rollback can retry the identical command within the original budget.
export async function transact(
  worker,
  account,
  op,
  input,
  { lose = false } = {},
) {
  const start = performance.now(),
    deadline = start + 5000,
    attempts = [];
  const body = JSON.parse(JSON.stringify(input));
  assert.ok(writes.has(op) && body.receipt_only === false);
  let state, receipt, ack;
  for (let index = 0; index < 3; index++) {
    const result = await attempt(worker, account.access, op, body, deadline);
    if (lose && result.state === "committed") {
      result.status = 0;
      result.data = { code: "lost" };
      result.state = "uncertain";
    }
    const { data, ...timing } = result;
    attempts.push({ ...timing, code: data.code });
    state = result.state;
    if (state === "committed") ack = data;
    if (
      state !== "rejected" ||
      !["40001", "40P01", "57014"].includes(data.code) ||
      index === 2
    )
      break;
  }
  const returned = Math.round(performance.now() - start);
  // Verification is a separate bounded read and cannot extend dispatch authority.
  const probe = await attempt(null, account.access, op, {
    ...body,
    receipt_only: true,
  });
  if (probe.status === 200 && probe.data.recorded !== false) {
    receipt = probe.data;
    if (ack) assert.deepEqual(receipt, ack);
    state = "committed";
  } else if (probe.status !== 200 || state === "committed") state = "uncertain";
  return {
    state,
    receipt,
    metrics: {
      state,
      attempts,
      returned,
      probeMs: probe.ms,
      probe: probe.status,
      recorded: !!receipt,
      total: Math.round(performance.now() - start),
    },
  };
}
