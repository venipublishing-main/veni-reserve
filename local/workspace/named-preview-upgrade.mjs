import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { fixedCommitClock } from "../practitioner-schedules/engine-fixture.mjs";
import { ok, rpc, sql } from "../practitioner-schedules/fixture.mjs";

export async function probeNamedPreview(
  { f, booking, args, historical, workspace, requestKey },
  version,
) {
  const rpcOk = (name, fields) =>
    rpc(f.token, name, { target: f.target, booking, ...fields }).then(ok);
  const authorized = await rpcOk("named_move_day", args);
  assert.ok(authorized.starts.length);
  // The day is evaluated at the same fixed instant while the commit clock advances.
  const firstStart = authorized.starts[0];
  const clock = sql(
    "select pg_get_functiondef('reserve_internal.operator_commit_time()'::regprocedure)",
  );
  try {
    await fixedCommitClock(async () => {
      assert.deepEqual(await rpcOk("named_move_day", args), authorized);
    }, firstStart);
    await fixedCommitClock(async () => {
      const response = await rpc(f.token, "named_move_day", {
        target: f.target,
        booking,
        ...args,
      });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).message, "booking_window");
    }, firstStart + 1);
  } finally {
    sql(clock);
  }
  for (const { args, receipt } of historical)
    assert.deepEqual(
      await ok(await rpc(f.token, "reschedule_operator_appointment", args)),
      receipt,
    );
  for (const [args, saved] of workspace)
    assert.deepEqual(
      await rpcOk("move_scheduled_appointment", {
        ...args,
        receipt_only: true,
      }),
      saved,
    );
  // A real historical No Preference receipt created before the interface was restricted.
  const legacy = historical.find(
    (row) => row.args.selection === "NO_PREFERENCE",
  );
  const elapsed = [];
  let bytes;
  for (let i = 0; i < 32; i++) {
    const begin = performance.now();
    const r = await rpc(
      f.token,
      "reschedule_operator_appointment",
      legacy.args,
    );
    const text = await r.text();
    const ms = performance.now() - begin;
    assert.equal(r.status, 200);
    assert.deepEqual(JSON.parse(text), legacy.receipt);
    bytes = Buffer.byteLength(text);
    if (i >= 2) elapsed.push(ms);
  }
  elapsed.sort((a, b) => a - b);
  console.log(
    "Historical receipt HTTP",
    JSON.stringify({
      version,
      warmups: 2,
      n: elapsed.length,
      median: (elapsed[14] + elapsed[15]) / 2,
      p95: elapsed[28],
      max: elapsed[29],
      bytes,
      timeouts: 0,
      retries: 0,
    }),
  );
  const db = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  await db.connect();
  let sample;
  try {
    sample = await measureMatchedMove(
      db,
      f.token,
      [
        f.target,
        booking,
        args.expected,
        requestKey,
        f.service,
        f.location,
        args.destination,
        firstStart,
        authorized.review,
      ],
      2,
      30,
    );
  } finally {
    await db.end();
  }
  const { timings, decision } = sample;
  timings.sort((a, b) => a - b);
  console.log(
    "Matched move SQL before transaction end",
    JSON.stringify({
      version,
      warmups: 2,
      n: timings.length,
      median: (timings[14] + timings[15]) / 2,
      p95: timings[28],
      max: timings[29],
      timeouts: 0,
      retries: 0,
    }),
  );
  return { authorized, decision };
}

// Execute the full authoritative decision and restore the identical input revision for the next sample.
export async function measureMatchedMove(db, token, values, warmups, samples) {
  const timings = [];
  let decision;
  for (let i = 0; i < warmups + samples; i++) {
    await db.query("begin isolation level serializable");
    try {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        Buffer.from(token.split(".")[1], "base64url").toString(),
      ]);
      const begin = performance.now();
      const result = await db.query(
        "select public.reserve_move_scheduled_appointment($1,$2,$3,$4,$5,$6,$7,$8,$9,false) as receipt",
        values,
      );
      const ms = performance.now() - begin;
      decision = result.rows[0].receipt;
      assert.equal(decision.revision, values[2] + 1);
      if (i >= warmups) timings.push(ms);
    } finally {
      await db.query("rollback");
    }
  }
  return { timings, decision };
}
