import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { dayConnection } from "../published-catalogue/day-reader.mjs";
import {
  authorize,
  newUser,
  sql,
  ok,
  rpc,
} from "../practitioner-schedules/fixture.mjs";
import { decision as restoreGrant } from "../published-catalogue/fixture.mjs";

export async function requestRaces({
  stack,
  f,
  t,
  date,
  site,
  q,
  reader,
  submit,
  guest,
  prepare,
  args,
  offer,
  commit,
  call,
  fail,
  detail,
  resetAttempts,
  count,
  policy,
  setClock,
  clock,
  originalClock,
  customer,
}) {
  const options = {
      ...dayConnection(stack),
      user: "postgres",
      password: "postgres",
    },
    db = new pg.Client(options),
    observer = new pg.Client(options);
  await db.connect();
  await observer.connect();
  const peer = await newUser(),
    peerToken = await authorize(f.client, peer.token),
    member = randomUUID();
  sql(
    `begin isolation level serializable;insert into reserve.users(id) values('${peer.id}') on conflict do nothing;insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${t}','${peer.id}','ACTIVE');insert into reserve.membership_roles select '${member}',id from reserve.roles where kind='SYSTEM' and code='admin';commit`,
  );
  const login = async () => {
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(f.token.split(".")[1], "base64url").toString(),
    ]);
  };
  const write = async (a) => {
    await login();
    return (
      await db.query(
        "select public.reserve_request_decision($1,$2,$3,$4,$5,$6,'commit',$7) v",
        [t, a.request_id, 1, a.decision, a.reason, a.operation, a.review],
      )
    ).rows[0].v;
  };
  let locks = 0,
    retries = 0;
  async function rpcResult(make) {
    for (let n = 0; n < 3; n++) {
      const r = await make(),
        v = await r.json();
      if (["40001", "40P01"].includes(v.code) && n < 2) {
        retries++;
        continue;
      }
      return { ok: r.ok, value: v };
    }
  }
  async function hold(first, other) {
    await db.query("begin isolation level serializable");
    let pending;
    try {
      const a = await first();
      pending = Promise.resolve()
        .then(other)
        .then(
          (v) => ({ v }),
          (e) => ({ e }),
        );
      const until = Date.now() + 4000;
      for (;;) {
        if (
          (
            await observer.query(
              "select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) waiting",
              [db.processID],
            )
          ).rows[0].waiting
        )
          break;
        assert.ok(
          Date.now() < until,
          "Missing observed database lock dependency",
        );
        await delay(5);
      }
      locks++;
      await db.query("commit");
      const b = await pending;
      if (b.e) throw b.e;
      return [a, b.v];
    } finally {
      await db.query("rollback");
      await pending;
    }
  }
  const localDate = (offset) =>
    new Date(Date.parse(date + "T12:00:00Z") + offset * 86400000)
      .toISOString()
      .slice(0, 10);
  const slot = async (d) => (await reader.read({ q, date: d })).starts[0];
  const create = async (d, email) =>
    submit(await slot(d), email, "Synthetic", d);
  const command = (a, token) => rpcResult(() => commit(a, token));
  try {
    for (const [index, kind] of [
      "second approval",
      "decline",
      "withdraw",
      "second request",
      "operator creation",
    ].entries()) {
      resetAttempts();
      const d = localDate(index + 1),
        start = await slot(d),
        ticket = await create(d),
        a = await offer(args(ticket.key));
      let other, second;
      if (kind === "second approval" || kind === "decline") {
        const b = await offer(
          args(ticket.key, kind === "decline" ? "DECLINED" : "ACCEPTED"),
          peerToken,
        );
        other = () => command(b, peerToken);
      }
      if (kind === "withdraw")
        other = () =>
          guest.withdraw(site, ticket.key, ticket.secret, 1).then(
            () => ({ ok: true }),
            (e) => ({ ok: false, value: { message: e.message } }),
          );
      if (kind === "second request") {
        second = await create(d);
        const b = await offer(args(second.key));
        other = () => command(b);
      }
      if (kind === "operator creation") {
        const fields = {
          target: t,
          customer,
          service: f.hand,
          location: f.river,
          practitioner: f.mara,
          start_ms: start,
        };
        const { review } = await ok(
            await rpc(f.token, "creation_review", fields),
          ),
          request_key = randomUUID();
        other = () =>
          rpcResult(() =>
            rpc(f.token, "commit_creation", {
              ...fields,
              request_key,
              review,
              receipt_only: false,
            }),
          );
      }
      const initial = count("appointments"),
        [aReceipt, b] = await hold(() => write(a), other);
      assert.ok(aReceipt.recorded);
      assert.equal(b.ok, false, kind);
      assert.ok(
        [
          "stale_revision",
          "stale_request",
          "stale_time",
          "capacity_conflict",
          "occupied",
          "outside_availability",
          "time_unavailable",
          "stale_offer",
        ].includes(b.value.message),
        kind + " " + b.value.message,
      );
      assert.equal(count("appointments"), initial + 1);
      if (second)
        assert.equal((await ok(await detail(second.key))).state, "PENDING");
      console.log("PASS observed acceptance versus " + kind);
    }
    const d = localDate(7),
      pending = await create(d),
      a = await offer(args(pending.key));
    for (const source of ["Account grant", "publication"]) {
      const [, loser] = await hold(
        async () => {
          await db.query(
            "update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=$1",
            [t],
          );
          if (source === "Account grant")
            await db.query(
              "update veni_account_entitlements.reserve_publish_grants set revoked_at=now() where business_id=$1 and revoked_at is null",
              [t],
            );
          else
            await db.query(
              "update reserve_sample.publication set version=gen_random_uuid() where tenant_id=$1",
              [t],
            );
        },
        () => command(a),
      );
      assert.equal(loser.value.message, "publication_unavailable");
      assert.equal((await ok(await detail(pending.key))).state, "PENDING");
      if (source === "Account grant") restoreGrant(t);
      else
        sql(
          `begin;update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id='${t}';update reserve_sample.publication set version='${q.version}' where tenant_id='${t}';commit`,
        );
      console.log("PASS observed acceptance versus " + source + " withdrawal");
    }
    const config = await ok(
        await rpc(f.token, "admission_configuration", {
          target: t,
          after_service: null,
        }),
      ),
      fields = {
        target: t,
        expected: config.business.revision,
        proposal: { mode: "APPROVAL_REQUIRED", suspended: true },
        request_key: randomUUID(),
      };
    const pause = await ok(
      await rpc(f.token, "admission_decision", {
        ...fields,
        action: "review",
        review: null,
      }),
    );
    const [, policyResult] = await hold(
      () => write(a),
      () =>
        rpcResult(() =>
          rpc(f.token, "admission_decision", {
            ...fields,
            action: "commit",
            review: pause.review,
          }),
        ),
    );
    assert.ok(policyResult.ok);
    console.log(
      "PASS observed admission withdrawal ordered after valid conversion",
    );
    // The independent admission operation above advanced the authoritative version.
    await policy("APPROVAL_REQUIRED", false, null, true);
    await policy("INSTANT", false, f.hand);
    const iq = { ...q, service: f.hand };
    for (const quota of [false, true]) {
      const email = randomUUID() + "@example.invalid",
        d = localDate(quota ? 10 : 9);
      const future = [];
      if (quota) {
        for (const n of [14, 15]) {
          const p = await create(localDate(n), email);
          future.push(await ok(await commit(await offer(args(p.key)))));
        }
      }
      resetAttempts();
      const pending = await create(d, email),
        accept = await offer(args(pending.key));
      const instantDate = quota ? localDate(16) : d,
        when = (await reader.read({ q: iq, date: instantDate })).starts[0];
      if (!quota) assert.equal(when, await slot(d));
      const instant = await prepare(
          when,
          email,
          "Synthetic",
          instantDate,
          iq,
          "INSTANT",
        ),
        ops = count("guest_operations"),
        appts = count("appointments");
      const [, loser] = await hold(
        () => write(accept),
        () => guest.commit(site, instant),
      );
      assert.equal(loser.ok, false);
      assert.equal(loser.reason, quota ? "practice_contact" : "stale_time");
      assert.equal(count("guest_operations"), ops);
      assert.equal(count("appointments"), appts + 1);
      if (quota) {
        const waiting = await create(localDate(17), email),
          next = args(waiting.key);
        const checkQuota = async (allowed) => {
          const result = await call(next, "review");
          if (allowed) await ok(result);
          else await fail(result, ["public_limit"]);
        };
        await checkQuota(false);
        await ok(
          await rpc(f.token, "cancel_scheduled_appointment", {
            target: t,
            booking: future[0].appointment,
            expected: 1,
            request_key: randomUUID(),
            reason: "CUSTOMER_REQUEST",
            receipt_only: false,
          }),
        );
        await checkQuota(true);
        const retry = await guest.commit(site, instant);
        assert.ok(retry.ok, retry.reason);
        await checkQuota(false);
        for (const [i, op] of [
          "check_in_appointment",
          "start_service_appointment",
          "complete_service_appointment",
        ].entries()) {
          await ok(
            await rpc(f.token, op, {
              target: t,
              booking: future[1].appointment,
              expected: i + 1,
              request_key: randomUUID(),
              receipt_only: false,
            }),
          );
          await checkQuota(i === 2);
        }
        console.log(
          "PASS cancellation and completion release future contact quota; check-in and start retain it",
        );
      }
      console.log(
        "PASS observed acceptance versus instant booking at " +
          (quota ? "last verified-contact quota" : "same buffered capacity"),
      );
    }
    resetAttempts();
    const exp = await create(localDate(11)),
      ex = await offer(args(exp.key));
    // A disposable session clock change crosses the exact expiry between write and deferred validation.
    setClock(
      "coalesce(nullif(current_setting('fixture.request_time',true),'')::timestamptz,clock_timestamp())",
    );
    try {
      await db.query("begin isolation level serializable");
      await write(ex);
      const expires = (await ok(await detail(exp.key))).expires;
      await db.query("select set_config('fixture.request_time',$1,true)", [
        expires,
      ]);
      await assert.rejects(
        db.query("commit"),
        (e) => e.message === "request_expired",
      );
      assert.equal((await ok(await detail(exp.key))).state, "PENDING");
    } finally {
      await db.query("rollback");
      originalClock(clock);
    }
    console.log(
      "PASS exact expiry during conversion rolls back. Observed database waits=" +
        locks +
        "; serialization retries=" +
        retries,
    );
  } finally {
    await db.end();
    await observer.end();
  }
}
