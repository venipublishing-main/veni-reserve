import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setInterval, clearInterval } from "node:timers";
import pg from "pg";
import { dayConnection } from "./day-reader.mjs";
import { sql, rpc, ok } from "../practitioner-schedules/fixture.mjs";

export async function guestMeasurements({
  stack,
  t,
  site,
  q,
  date,
  reader,
  writer,
  second,
  policy,
  payload,
  identity,
  resetAttempts,
  count,
  good,
  customer,
  token,
  mailbox,
  verification,
}) {
  const samples = new Map(),
    pending = [];
  const monitor = new pg.Client({
    ...dayConnection(stack),
    user: "postgres",
    password: "postgres",
  });
  await monitor.connect();
  let polling = false,
    lockSamples = 0,
    peakBlocked = 0;
  const timer = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      const { rows } = await monitor.query(
        "select count(*)::int n from pg_stat_activity where wait_event_type='Lock' and usename in ('reserve_sample_commit_transport','reserve_sample_guest_delivery','authenticator')",
      );
      if (rows[0].n) {
        lockSamples++;
        peakBlocked = Math.max(peakBlocked, rows[0].n);
      }
    } finally {
      polling = false;
    }
  }, 50);
  async function timed(name, i, fn) {
    const initialRetries = writer.retryCount + second.retryCount;
    const start = performance.now();
    let result, failed;
    try {
      result = await fn();
      return result;
    } catch (e) {
      failed = e;
      throw e;
    } finally {
      if (i >= 2) {
        if (!samples.has(name)) samples.set(name, []);
        samples
          .get(name)
          .push({
            ms: performance.now() - start,
            ok: !failed && result?.ok !== false,
            retries: writer.retryCount + second.retryCount - initialRetries,
            timeout: /timeout|unknown|57014/i.test(
              String(failed?.code ?? failed?.message ?? result?.reason ?? ""),
            ),
          });
      }
    }
  }
  const confirmed = async (p, id) =>
    writer.prepare(site, p, id, await verification(id, p.people.email));
  try {
    await policy("APPROVAL_REQUIRED");
    const requestStart = (await reader.read({ q, date })).starts.at(-1);
    for (let i = 0; i < 32; i++) {
      // Independent latency cohorts isolate the global/tenant windows from the
      // saturation experiment. No operational quota or receipt is cleared.
      if (i % 2 === 0) resetAttempts();
      const id = identity(),
        address = "sample-" + i + "@example.invalid",
        p = payload(requestStart, address);
      assert.ok(
        await timed("attempt admission", i, () => writer.traffic(site)),
      );
      const challenge = await timed("verification issuance", i, () =>
        writer.issue(q, id, address, "APPROVAL_REQUIRED"),
      );
      const proof = await timed("verification checking", i, () =>
        writer.verify(
          q,
          id,
          address,
          "APPROVAL_REQUIRED",
          challenge,
          mailbox.get(address),
        ),
      );
      assert.ok(proof);
      const ticket = await timed("request review", i, () =>
        writer.prepare(site, p, id, proof),
      );
      const receipt = good(
        await timed("request commitment", i, () => writer.commit(site, ticket)),
      );
      pending.push(ticket);
      assert.deepEqual(
        await timed("request receipt", i, () =>
          second.recover(site, ticket.key, ticket.secret),
        ),
        receipt,
      );
      const copy = await confirmed(p, identity());
      assert.equal(
        (await timed("semantic duplicate", i, () => second.commit(site, copy)))
          .reason,
        "practice_contact",
      );
    }
    const openCount = () =>
      Number(
        sql(
          `select count(*) from reserve_internal.booking_requests r where tenant_id='${t}' and expires>now() and not exists(select from reserve_internal.booking_request_events e where e.id=r.id and revision>1)`,
        ),
      );
    while (openCount() < 49) {
      resetAttempts();
      const id = identity(),
        p = payload(requestStart, randomUUID() + "@example.invalid");
      good(await writer.commit(site, await confirmed(p, id)));
    }
    resetAttempts();
    const last = await Promise.all(
      [1, 2].map(() =>
        confirmed(
          payload(requestStart, randomUUID() + "@example.invalid"),
          identity(),
        ),
      ),
    );
    const won = await Promise.all(
      last.map((ticket, i) => (i ? second : writer).commit(site, ticket)),
    );
    assert.equal(won.filter((r) => r.ok).length, 1);
    assert.equal(openCount(), 50);
    const blocked = last[won[0].ok ? 1 : 0];
    for (let i = 0; i < 32; i++) {
      if (i % 4 === 0) resetAttempts();
      assert.equal(
        (
          await timed("pending quota conflict", i, () =>
            writer.commit(site, blocked),
          )
        ).reason,
        "practice_contact",
      );
    }
    for (const [i, ticket] of pending.entries()) {
      if (i % 6 === 0) resetAttempts();
      assert.equal(
        (
          await timed("request withdrawal", i, () =>
            writer.withdraw(site, ticket.key, ticket.secret, 1),
          )
        ).state,
        "WITHDRAWN",
      );
    }
    await policy("INSTANT");
    for (let i = 0; i < 32; i++) {
      if (i % 2 === 0) resetAttempts();
      const d = new Date(date + "T12:00:00Z");
      d.setUTCDate(d.getUTCDate() + Math.floor(i / 4) * 7 + 1);
      const local = d.toISOString().slice(0, 10),
        slots = await reader.read({ q, date: local });
      const p = {
        ...payload(slots.starts[0], "instant-" + i + "@example.invalid"),
        date: local,
        ...(i === 0 ? { staff: null } : {}),
      };
      const ticket = await confirmed(p, identity());
      const r = good(
        await timed("protected instant booking", i, () =>
          writer.commit(site, ticket),
        ),
      );
      assert.match(r.reference, /^VR-/);
      d.setUTCDate(d.getUTCDate() + 1);
      const operatorDate = d.toISOString().slice(0, 10);
      const args = {
        target: t,
        service: q.service,
        location: q.location,
        practitioner: q.staff,
        customer,
        start_ms: (await reader.read({ q, date: operatorDate })).starts.at(-1),
      };
      const offer = await ok(await rpc(token, "creation_review", args));
      await timed("operator booking", i, async () =>
        ok(
          await rpc(token, "commit_creation", {
            ...args,
            review: offer.review,
            request_key: randomUUID(),
            receipt_only: false,
          }),
        ),
      );
    }
    // Validate the separate three-future limit across regenerated guests sharing a contact.
    const shared = "future@example.invalid";
    for (let i = 0; i < 4; i++) {
      resetAttempts();
      const d = new Date(date + "T12:00:00Z");
      d.setUTCDate(d.getUTCDate() + 3 + i * 7);
      const local = d.toISOString().slice(0, 10),
        slots = await reader.read({ q, date: local });
      const p = {
          ...payload(slots.starts[0], shared, "Household" + i),
          date: local,
        },
        ticket = await confirmed(p, identity());
      const r = await writer.commit(site, ticket);
      if (i === 3) assert.equal(r.reason, "practice_contact");
      else good(r);
    }
    await policy("APPROVAL_REQUIRED");
    while (count("guest_operations") < 100) {
      resetAttempts();
      const p = payload(requestStart, randomUUID() + "@example.invalid");
      good(await writer.commit(site, await confirmed(p, identity())));
    }
    resetAttempts();
    const excess = await confirmed(
      payload(requestStart, randomUUID() + "@example.invalid"),
      identity(),
    );
    assert.equal(
      (await writer.commit(site, excess)).reason,
      "practice_contact",
    );
    assert.equal(count("guest_operations"), 100);
    console.log(
      "PASS pending-50 race, 3 future cross-guest limit, daily-100 limit, named and No Preference instant creation, unaffected operator",
    );
  } finally {
    clearInterval(timer);
    await monitor.end();
    for (const [scenario, rows] of samples) {
      const times = rows.map((r) => r.ms).sort((a, b) => a - b),
        n = rows.length;
      console.log(
        "GUEST_BENCH",
        JSON.stringify({
          scenario,
          n,
          success: rows.filter((r) => r.ok).length,
          rejected: rows.filter((r) => !r.ok).length,
          median: Math.round(
            (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2,
          ),
          p95: Math.round(times[Math.ceil(0.95 * n) - 1]),
          max: Math.round(times[n - 1]),
          retries: rows.reduce((sum, r) => sum + r.retries, 0),
          timeouts: rows.filter((r) => r.timeout).length,
        }),
      );
    }
    console.log(
      "GUEST_WAITS",
      JSON.stringify({ intervalMs: 50, lockSamples, peakBlocked }),
    );
  }
}
