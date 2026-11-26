import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { approve } from "./fixture.mjs";
import { fixedCommitClock } from "../practitioner-schedules/engine-fixture.mjs";
import {
  rpc,
  ok,
  sql,
  withFixtureClock,
} from "../practitioner-schedules/fixture.mjs";
import { canonicalAppointmentOccupancy } from "../../app/lib/appointment-occupancy.server.ts";
import { unconnectedConstraints } from "../../app/lib/location-constraints.server.ts";
import { revalidateAvailability } from "../../app/lib/revalidate-availability.server.ts";

export async function completionCapacity({
  f,
  slug,
  p,
  reader,
  prepare,
  submit,
  operator,
  identity,
  cancel = false,
  noShow = false,
}) {
  const { target, token } = f,
    { service, location, staff, date } = p;
  let start = p.start;
  const q = {
    slug,
    version: p.version,
    service,
    location,
    staff,
    automatic: false,
  };
  const publicDay = () => reader.read({ q, date });
  const preview = () =>
    revalidateAvailability(
      {
        target,
        service,
        location,
        on_date: date,
        start,
        selection: { mode: "NAMED", practitioner: staff },
      },
      {
        named: (args) => rpc(token, "read_service_day", args),
        aggregate: (args) => rpc(token, "read_no_preference_day", args),
        grid: () => ({ interval: 20 }),
        occupancy: canonicalAppointmentOccupancy(
          (args) => rpc(token, "read_appointment_occupancy", args),
          60000,
        ),
        constraints: unconnectedConstraints,
      },
    );
  const id = identity(await submit(await prepare(p), "completion journey"));
  const row = () =>
    JSON.parse(
      sql(
        `select to_jsonb(a) from reserve_internal.appointments a where id='${id}'`,
      ),
    );
  const original = row(),
    events = [];
  async function act(op, expected, extra = {}) {
    const input = {
      target,
      booking: id,
      expected,
      request_key: randomUUID(),
      ...extra,
    };
    const result = await ok(await rpc(token, op, input));
    assert.equal(result.revision, expected + 1);
    return { op, input, result };
  }
  let rev = original.revision;
  if (original.confirmation !== "PENDING")
    await act("confirm_operator_appointment", rev++, {
      new_confirmation: "PENDING",
    });
  for (const op of cancel || noShow
    ? ["confirm_pending_appointment"]
    : [
        "confirm_pending_appointment",
        "check_in_appointment",
        "start_service_appointment",
      ])
    events.push(await act(op, rev++, { receipt_only: false }));
  const started = row();
  assert.equal(started.status, cancel || noShow ? "SCHEDULED" : "IN_PROGRESS");
  assert.equal((await preview()).ok, false);
  assert.ok(!(await publicDay()).starts.includes(start));
  assert.equal((await operator(f, start)).ok, false);
  assert.equal(
    (await submit(await prepare(p), "occupied before completion")).ok,
    false,
  );
  if (noShow) {
    const premature = await rpc(token, "mark_no_show", {
      target,
      booking: id,
      expected: rev,
      request_key: randomUUID(),
      receipt_only: false,
    });
    assert.equal((await premature.json()).message, "too_early");
    return withFixtureClock(start + 900000, () =>
      fixedCommitClock(async () => {
        const originalStart = start;
        start = originalStart + 20 * 60000;
        assert.ok(
          start > originalStart + 900000 &&
            start < Number(started.service_end_ms),
        );
        assert.equal((await preview()).ok, false);
        assert.ok(!(await publicDay()).starts.includes(start));
        await release();
      }, start + 900000),
    );
  }
  await release();

  async function release() {
    events.push(
      await act(
        noShow
          ? "mark_no_show"
          : cancel
            ? "cancel_scheduled_appointment"
            : "complete_service_appointment",
        rev++,
        {
          receipt_only: false,
          ...(cancel ? { reason: "CUSTOMER_REQUEST" } : {}),
        },
      ),
    );
    const completed = row();
    assert.deepEqual(completed, {
      ...started,
      status: noShow ? "NO_SHOW" : cancel ? "CANCELLED" : "COMPLETED",
      revision: rev,
      updated_at: completed.updated_at,
    });
    assert.equal(completed.booking_source, "PUBLIC_BOOKING");
    assert.ok(completed.origin_principal_id);
    for (const { op, input, result } of events)
      assert.deepEqual(
        await ok(await rpc(token, op, { ...input, receipt_only: true })),
        result,
      );
    if (noShow) {
      const future = start;
      start = p.start;
      assert.equal((await preview()).ok, false);
      assert.ok(!(await publicDay()).starts.includes(start));
      assert.equal((await operator(f, start)).reason, "booking_window");
      assert.equal(
        (await submit(await prepare(p), "no retrospective public booking"))
          .reason,
        "stale_time",
      );
      start = future;
      p = { ...p, start };
    }
    const samples = [];
    for (let i = 0; i < 32; i++) {
      const then = performance.now();
      assert.equal((await preview()).ok, true);
      samples.push(performance.now() - then);
    }
    samples.splice(0, 2);
    samples.sort((a, b) => a - b);
    console.log(
      noShow
        ? "No-show future capacity M3 benchmark"
        : cancel
          ? "Cancelled-slot M3 benchmark"
          : "Released-slot M3 benchmark",
      JSON.stringify({
        warmups: 2,
        samples: samples.length,
        p50: samples[14],
        p95: samples[28],
        worst: samples[29],
      }),
    );
    assert.ok((await publicDay()).starts.includes(start));
    async function denied(reason, ticket) {
      const offer = await publicDay();
      assert.ok(
        !offer?.starts.includes(start),
        reason + " public availability",
      );
      const op = await operator(f, start),
        pub = await submit(ticket, "release constraint " + reason);
      assert.equal(op.ok, false, reason + " operator booking");
      assert.equal(pub.ok, false, reason + " public booking");
    }
    for (const [table, where, field, blocked, normal] of [
      [
        "operator_booking_locations",
        `location_id='${location}'`,
        "capacity_required",
        "true",
        "false",
      ],
      [
        "operator_booking_locations",
        `location_id='${location}'`,
        "hours_required",
        "true",
        "false",
      ],
      [
        "operator_booking_services",
        `service_id='${service}' and location_id='${location}'`,
        "resources_required",
        "true",
        "false",
      ],
      [
        "operator_booking_policies",
        `staff_id='${staff}'`,
        "external_busy_required",
        "true",
        "false",
      ],
      ["services", `id='${service}'`, "max_advance_days", "1", "null"],
      ["services", `id='${service}'`, "min_notice_minutes", "100800", "null"],
    ]) {
      if (noShow && field === "max_advance_days") continue;
      const set = (value) => {
        sql(
          `begin isolation level serializable;update reserve_internal.${table} set ${field}=${value} where tenant_id='${target}' and ${where};commit`,
        );
        if (table === "services") {
          // Editing catalogue data invalidates its publication. Exercise the
          // changed booking window against a fresh authorized publication.
          f.version = approve(target, slug);
          q.version = f.version;
          p.version = f.version;
        }
      };
      set(blocked);
      try {
        await denied(field, await prepare(p));
      } finally {
        set(normal);
      }
    }
    const closure = {
      entry: randomUUID(),
      practitioner: staff,
      location: null,
      on_date: date,
      opens: null,
      closes: null,
    };
    const ticket = await prepare(p);
    await f.write("save_dated_exception", {
      ...closure,
      expected: 0,
      cancel: false,
    });
    try {
      assert.equal((await preview()).ok, false);
      await denied("dated closure", ticket);
    } finally {
      await f.write("save_dated_exception", {
        ...closure,
        expected: 1,
        cancel: true,
      });
    }
    const schedule = JSON.parse(
      sql(
        `select jsonb_build_object('week',week,'revision',revision) from reserve_internal.practitioner_schedule_revisions where tenant_id='${target}' and staff_id='${staff}' order by revision desc limit 1`,
      ),
    );
    const save = (expected, week) =>
      f.write("save_practitioner_schedule", {
        practitioner: staff,
        expected,
        week,
      });
    const closed = await prepare(p);
    await save(
      schedule.revision,
      Array.from({ length: 7 }, () => []),
    );
    try {
      assert.equal((await preview()).ok, false);
      await denied("working hours", closed);
    } finally {
      await save(schedule.revision + 1, schedule.week);
    }
    const next = await operator(f, start);
    assert.equal(next.ok, true, JSON.stringify(next));
    const opId = next.receipt.appointment_id;
    if (cancel || noShow)
      await ok(
        await rpc(token, "cancel_scheduled_appointment", {
          target,
          booking: opId,
          expected: 1,
          request_key: randomUUID(),
          reason: "BUSINESS_REQUEST",
          receipt_only: false,
        }),
      );
    else
      for (const [idx, name] of [
        "check_in_appointment",
        "start_service_appointment",
        "complete_service_appointment",
      ].entries())
        await ok(
          await rpc(token, name, {
            target,
            booking: opId,
            expected: idx + 1,
            request_key: randomUUID(),
            receipt_only: false,
          }),
        );
    const replacement = identity(
      await submit(await prepare(p), "public booking on released interval"),
    );
    assert.notEqual(replacement, id);
    assert.equal((await preview()).ok, false);
    if (cancel || noShow) {
      await ok(
        await rpc(token, "cancel_scheduled_appointment", {
          target,
          booking: replacement,
          expected: 1,
          request_key: randomUUID(),
          reason: "OTHER",
          receipt_only: false,
        }),
      );
      const ticket = await prepare(p);
      const contenders = await Promise.all([
        operator(f, start),
        submit(ticket, "released-slot contention"),
      ]);
      assert.equal(contenders.filter((r) => r.ok).length, 1);
      assert.equal(
        sql(
          `select count(*) from reserve_internal.appointments where tenant_id='${target}' and staff_id='${staff}' and start_ms=${start} and reserve_internal.consumes_capacity(status)`,
        ),
        "1",
      );
      console.log(
        (noShow
          ? "PASS no-show: past start refused, future overlapping start reused"
          : "PASS cancellation release") +
          ", original terms, booking constraints, rebooking and mixed contention",
      );
    } else
      console.log(
        "PASS public booking through confirmation, check-in, start and completion; released interval revalidated by M3, M4 and M5 under notice, horizon, hours, exceptions and required external/location/resource sources",
      );
  }
}
