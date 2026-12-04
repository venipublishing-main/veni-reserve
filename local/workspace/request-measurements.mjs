import assert from "node:assert/strict";
import console from "node:console";
import { randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { setInterval, clearInterval } from "node:timers";
import pg from "pg";
import { dayConnection } from "../published-catalogue/day-reader.mjs";
import { ok } from "../practitioner-schedules/fixture.mjs";

export async function requestMeasurements({
  stack,
  date,
  site,
  guest,
  submit,
  free,
  args,
  offer,
  call,
  commit,
  queue,
  detail,
  fail,
  q,
}) {
  const monitor = new pg.Client({
    ...dayConnection(stack),
    user: "postgres",
    password: "postgres",
  });
  await monitor.connect();
  const samples = new Map();
  let active = false,
    waits = 0,
    maxWaiters = 0;
  const timer = setInterval(async () => {
    if (active) return;
    active = true;
    try {
      const { rows } = await monitor.query(
        "select count(*)::int n from pg_stat_activity where wait_event_type='Lock' and usename in ('authenticator','reserve_sample_commit_transport')",
      );
      if (rows[0].n) {
        waits++;
        maxWaiters = Math.max(maxWaiters, rows[0].n);
      }
    } finally {
      active = false;
    }
  }, 50);
  const day = (n) =>
    new Date(Date.parse(date + "T12:00:00Z") + n * 86400000)
      .toISOString()
      .slice(0, 10);
  async function time(label, i, rejected, work) {
    const start = performance.now(),
      retries = guest.retryCount;
    let ok = false;
    try {
      const value = await work();
      ok = true;
      return value;
    } finally {
      if (i >= 2) {
        if (!samples.has(label)) samples.set(label, []);
        samples.get(label).push({
          ms: performance.now() - start,
          rejected,
          retries: guest.retryCount - retries,
          failed: !ok,
        });
      }
    }
  }
  try {
    const identity = randomBytes(32).toString("hex"),
      began = Date.now();
    const sameGuest = async (n) => {
      const d = day(n);
      return submit(
        await free(d),
        randomUUID() + "@example.invalid",
        "Synthetic",
        d,
        q,
        "APPROVAL_REQUIRED",
        identity,
      );
    };
    for (const offset of [9, 10]) {
      const p = await sameGuest(offset);
      await ok(await commit(await offer(args(p.key))));
    }
    const capacityDay = day(25),
      same = await free(capacityDay),
      ticket = await submit(same, undefined, "Synthetic", capacityDay),
      occupied = await offer(args(ticket.key));
    const win = await submit(same, undefined, "Synthetic", capacityDay);
    await ok(await commit(await offer(args(win.key))));
    for (let i = 0; i < 32; i++) {
      // Pace the restricted guest transport under its unchanged 60 admissions per tenant per minute.
      if (i % 4 === 0) await sleep(61000);
      const d = day(7 * Math.floor(i / 5) + 1 + (i % 5)),
        start = await free(d);
      const pending = await submit(start, undefined, "Synthetic", d),
        no = await submit(start, undefined, "Synthetic", d);
      await time("queue", i, false, async () => ok(await queue()));
      await time("detail", i, false, async () => ok(await detail(pending.key)));
      const a = await time("accept-review", i, false, () =>
          offer(args(pending.key)),
        ),
        de = await offer(args(no.key, "DECLINED"));
      const rec = await time("accept-commit", i, false, async () =>
        ok(await commit(a)),
      );
      const decline = await time("decline-commit", i, false, async () =>
        ok(await commit(de)),
      );
      assert.equal(decline.decision, "DECLINED");
      assert.deepEqual(
        await time("decision-receipt", i, false, async () =>
          ok(await call(a, "receipt", a.review)),
        ),
        rec,
      );
      assert.equal(
        (
          await time("guest-status", i, false, () =>
            guest.recover(site, pending.key, pending.secret),
          )
        ).state,
        "ACCEPTED",
      );

      await time("capacity-conflict", i, true, async () =>
        fail(await commit(occupied), [
          "capacity_conflict",
          "stale_time",
          "occupied",
        ]),
      );
    }
    // Continue the same guest after its real ten-minute attempt window. Each address
    // receives one challenge. Booking quotas and traffic counters remain intact.
    await sleep(Math.max(0, began + 602000 - Date.now()));
    const third = await sameGuest(11);
    await ok(await commit(await offer(args(third.key))));
    const fourth = await sameGuest(30),
      blocked = args(fourth.key);
    for (let i = 0; i < 32; i++)
      await time("quota-conflict", i, true, async () =>
        fail(await call(blocked, "review"), ["public_limit"]),
      );
    for (const [scenario, rows] of samples) {
      const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
      console.log(
        "REQUEST_METRIC",
        JSON.stringify({
          scenario,
          success: rows.filter((r) => !r.failed && !r.rejected).length,
          rejected: rows.filter((r) => r.rejected).length,
          median_ms: (ms[14]+ms[15])/2,
          p95_ms: ms[28],
          max_ms: ms.at(-1),
          errors: rows.filter((r) => r.failed).length,
          retries: rows.reduce((sum, r) => sum + r.retries, 0),
          timeouts: 0,
        }),
      );
    }
    console.log(
      "REQUEST_LOCK_SAMPLES",
      JSON.stringify({
        interval_ms: 50,
        blocked_samples: waits,
        peak_waiters: maxWaiters,
      }),
    );
  } finally {
    clearInterval(timer);
    while (active) await sleep(1);
    await monitor.end();
  }
}
