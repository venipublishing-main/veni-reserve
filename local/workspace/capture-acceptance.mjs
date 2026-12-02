import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  withEngine,
  fixedCommitClock,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  sql,
  rpc,
  newUser,
  authorize,
  withdrawClient,
  approveClient,
  request,
} from "../practitioner-schedules/fixture.mjs";
import { policyFixture } from "./capture-upgrade.mjs";

// Hold the actual first decision open and observe the other backend waiting for
// its transaction before releasing it. The waiting side always uses PostgREST.
async function ordered(token, name, args, other) {
  const db = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    database: "postgres",
    user: "postgres",
    password: "postgres",
  });
  await db.connect();
  let pending;
  try {
    await db.query("begin isolation level serializable");
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(token.split(".")[1], "base64url").toString(),
    ]);
    const keys = Object.keys(args);
    const result = await db.query(
      "select public.reserve_" +
        name +
        "(" +
        keys.map((k, i) => k + "=>$" + (i + 1)).join(",") +
        ") result",
      keys.map((k) => (k === "capture" ? JSON.stringify(args[k]) : args[k])),
    );
    const {
      rows: [{ pid }],
    } = await db.query("select pg_backend_pid() pid");
    pending = other();
    const deadline = Date.now() + 15000;
    while (
      sql(
        `select exists(select from pg_stat_activity where ${Number(pid)}=any(pg_blocking_pids(pid)))`,
      ) !== "t"
    ) {
      assert.ok(
        Date.now() < deadline,
        "No observed lock dependency for " + name,
      );
      await delay(25);
    }
    await db.query("commit");
    console.log("PASS observed blocked backend behind " + name);
    return [result.rows[0].result, await pending];
  } finally {
    await db.query("rollback");
    await db.end();
    await pending;
  }
}

await withEngine((f) =>
  fixedCommitClock(async () => {
    const { target, token } = f,
      telephone = "booking_terms.telephone",
      alt = "privacy_notice.in_person";
    const query = async (name, args, who = token) => {
      for (let retries = 0; retries < 4; retries++) {
        const response = await rpc(who, name, args),
          v = await response.json();
        if (!["40001", "40P01"].includes(v.code))
          return { ok: response.ok, v, retries };
      }
      throw Error("Serialization retries exhausted");
    };
    const pass = (r) => (assert.ok(r.ok, JSON.stringify(r.v)), r.v);
    const deny = (r, reason) => (
      assert.equal(r.ok, false),
      assert.equal(r.v.message, reason)
    );
    const config = (who = token, id = target) =>
      query("capture_configuration", { target: id }, who);
    const decide = (mode, d, who = token) =>
      query("capture_decision", { target, review: null, ...d, mode }, who);
    const offer = async (expected, routes, who = token) => {
      const d = { expected, routes, request_key: randomUUID() };
      return { ...d, review: pass(await decide("review", d, who)).review };
    };
    assert.deepEqual(pass(await config()), {
      revision: 0,
      history: [],
      approved: [],
      actions: ["approve", "withdraw"],
      routes: [
        "booking_terms",
        "cancellation",
        "privacy_notice",
        "required_consent",
        "service_acknowledgement",
      ].flatMap((p) => [p + ".in_person", p + ".telephone"]),
    });
    deny(await config(token, randomUUID()), "unauthorized");
    deny(await config(f.owner.token), "unauthorized");
    const anon = await request("/rest/v1/rpc/reserve_capture_configuration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ target }),
    });
    assert.ok([401, 403].includes(anon.status));
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const t of [
        "assisted_capture_policy",
        "capture_policy_changes",
        "booking_consent_evidence",
      ]) {
        assert.equal(
          sql(
            `select has_any_column_privilege('${role}','reserve_internal.${t}','select,insert,update') or has_table_privilege('${role}','reserve_internal.${t}','delete')`,
          ),
          "f",
        );
      }
      assert.equal(
        sql(
          `select bool_or(has_function_privilege('${role}',oid,'execute')) from pg_proc where pronamespace='reserve_internal'::regnamespace and proname in ('can_manage_capture','capture_stamp','bind_capture_revision','capture_routes')`,
        ),
        "f",
      );
      if (role !== "authenticated")
        assert.equal(
          sql(
            `select bool_or(has_function_privilege('${role}',oid,'execute')) from pg_proc where pronamespace='public'::regnamespace and proname in ('reserve_capture_decision','reserve_capture_configuration')`,
          ),
          "f",
        );
    }
    const u = await newUser(),
      peer = await authorize(f.client, u.token),
      member = randomUUID(),
      custom = randomUUID();
    deny(await config(peer), "unauthorized");
    sql(`begin isolation level serializable;insert into reserve.users(id) values('${u.id}');insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${u.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','capture','Capture manager');commit`);
    function assign(id) {
      sql(
        `begin isolation level serializable;delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${id}');commit`,
      );
    }
    function rights(codes) {
      sql(
        `begin isolation level serializable;delete from reserve.role_permissions where role_id='${custom}';insert into reserve.role_permissions values ${codes.map((c) => `('${custom}','${c}')`).join(",")};commit`,
      );
    }
    for (const n of [3, 4]) {
      assign("10000000-0000-4000-8000-00000000000" + n);
      deny(await config(peer), "unauthorized");
    }
    assign("10000000-0000-4000-8000-000000000002");
    const admin = await offer(0, [alt], peer);
    assert.equal(pass(await decide("commit", admin, peer)).actor, u.id);
    assign(custom);
    for (const caps of [
      ["tenant.settings_manage"],
      [
        "tenant.read",
        "appointments.create",
        "booking_forms.read",
        "booking_answers.record",
        "booking_policies.record",
        "customers.update",
      ],
    ]) {
      rights(caps);
      deny(await config(peer), "unauthorized");
      deny(await decide("receipt", admin, peer), "unauthorized");
    }
    rights(["tenant.read", "tenant.settings_manage"]);
    assert.equal(pass(await decide("receipt", admin, peer)).membership, member);
    for (const routes of [
      [alt, alt],
      ["marketing.telephone"],
      ["booking_terms.email"],
      [null],
    ]) {
      deny(
        await decide("review", {
          expected: 1,
          routes,
          request_key: randomUUID(),
        }),
        "invalid_request",
      );
    }
    deny(
      await decide("review", {
        expected: 1,
        routes: [alt],
        request_key: randomUUID(),
      }),
      "unchanged_routes",
    );
    const d = await offer(1, [telephone, alt], peer);
    withdrawClient(f.client);
    try {
      deny(await decide("commit", d, peer), "unauthorized");
      deny(await decide("receipt", admin, peer), "unauthorized");
    } finally {
      approveClient(f.client);
    }
    const twin = await Promise.all([
      decide("commit", d, peer),
      decide("commit", d, peer),
    ]);
    assert.deepEqual(pass(twin[0]), pass(twin[1]));
    assert.equal(twin[0].v.revision, 2);
    deny(
      await decide("receipt", { ...d, routes: [] }, peer),
      "request_conflict",
    );
    const a = await offer(2, [telephone]),
      b = await offer(2, [], peer);
    const race = await Promise.all([
      decide("commit", a),
      decide("commit", b, peer),
    ]);
    assert.equal(race.filter((r) => r.ok).length, 1);
    deny(
      race.find((r) => !r.ok),
      "stale_revision",
    );
    let cfg = pass(await config());
    if (cfg.approved.length !== 1) {
      pass(await decide("commit", await offer(cfg.revision, [telephone])));
      cfg = pass(await config());
    }
    // Force failure after each write and compare both history and live registry.
    const swap = await offer(cfg.revision, [alt]);
    for (const [table, op] of [
      ["capture_policy_changes", "insert"],
      ["assisted_capture_policy", "delete"],
      ["assisted_capture_policy", "insert"],
    ]) {
      sql(`create function reserve_internal.capture_abort_fixture() returns trigger language plpgsql as $$begin raise exception 'fixture rollback';end$$;
    create trigger capture_abort after ${op} on reserve_internal.${table} for each row when (${op === "delete" ? "old" : "new"}.tenant_id='${target}') execute function reserve_internal.capture_abort_fixture()`);
      try {
        assert.equal((await decide("commit", swap)).ok, false);
        assert.deepEqual(pass(await config()), cfg);
        assert.deepEqual(pass(await decide("receipt", swap)), {
          recorded: false,
        });
      } finally {
        sql(
          "drop trigger capture_abort on reserve_internal." +
            table +
            ";drop function reserve_internal.capture_abort_fixture()",
        );
      }
    }
    const book = policyFixture(f, await f.add()),
      booked = await book.offer(2),
      outstanding = await book.offer(3);
    const withdrawal = await offer(cfg.revision, []);
    const [receipt, winner] = await ordered(
      token,
      "commit_assisted_creation",
      booked,
      () => decide("commit", withdrawal),
    );
    pass(winner);
    const evidence = () =>
      sql(
        `select to_jsonb(e) from reserve_internal.booking_consent_evidence e where appointment_id='${receipt.appointment_id}'`,
      );
    const original = evidence();
    assert.ok(JSON.parse(original).approval_revision > 0);
    const commitBooking = (args) => query("commit_assisted_creation", args);
    deny(await commitBooking(outstanding), "evidence_required");
    pass(await decide("commit", await offer(winner.v.revision, [telephone])));
    deny(await commitBooking(outstanding), "offer_changed");
    const fresh = await book.offer(3),
      next = await offer(winner.v.revision + 1, []);
    const [, loser] = await ordered(
      token,
      "capture_decision",
      { target, ...next, mode: "commit" },
      () => commitBooking(fresh),
    );
    deny(loser, "evidence_required");
    assert.equal(evidence(), original);
    assert.deepEqual(
      pass(
        await commitBooking({ ...booked, receipt_only: true, capture: null }),
      ),
      receipt,
    );
    assert.equal(
      sql(
        `select count(*) from reserve_internal.appointments where tenant_id='${target}'`,
      ),
      "1",
    );
    const samples = new Map();
    async function sample(name, i, fn) {
      const start = performance.now(),
        r = await fn();
      if (i >= 2) {
        if (!samples.has(name)) samples.set(name, []);
        samples.get(name).push([performance.now() - start, r.retries]);
      }
      return r;
    }
    for (let i = 0; i < 32; i++) {
      let { revision } = pass(
        await sample("configuration read", i, () => config()),
      );
      for (const [action, routes] of [
        ["approve", [telephone]],
        ["withdraw", []],
      ]) {
        const req = { expected: revision, request_key: randomUUID(), routes };
        const rev = pass(
          await sample("configuration review", i, () => decide("review", req)),
        );
        const cmd = { ...req, review: rev.review };
        const committed = pass(
          await sample(action, i, () => decide("commit", cmd)),
        );
        assert.deepEqual(
          pass(await sample("receipt", i, () => decide("receipt", cmd))),
          committed,
        );
        deny(
          await sample("revision conflict", i, () =>
            decide("review", { ...req, request_key: randomUUID() }),
          ),
          "stale_revision",
        );
        revision++;
      }
    }
    for (const [scenario, values] of samples) {
      const v = values.map((x) => x[0]).sort((a, b) => a - b),
        n = v.length;
      console.log(
        "CAPTURE_BENCH " +
          JSON.stringify({
            scenario,
            n,
            median: (v[n / 2 - 1] + v[n / 2]) / 2,
            p95: v[Math.ceil(n * 0.95) - 1],
            max: v[n - 1],
            retries: values.reduce((a, x) => a + x[1], 0),
            timeouts: 0,
          }),
      );
    }
    assert.equal(pass(await config()).history.length, 20);
    console.log(
      "PASS capture role matrix, default deny, atomic history, exact recovery, rollback, competing managers, both booking fence orders and anti-ABA",
    );
  }),
);
