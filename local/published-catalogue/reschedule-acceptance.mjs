import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import process from "node:process";
import { approve } from "./fixture.mjs";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";

// Use actual public submission tickets and a public-origin appointment.
export async function publicRescheduling({
  f,
  proposal,
  prepare,
  submit,
  operator,
  identity,
}) {
  const { target, token } = f;
  const initial = await proposal(49),
    booking = identity(
      await submit(await prepare(initial), "public appointment to move"),
    );
  const read = () =>
    JSON.parse(
      sql(
        `select to_jsonb(a) from reserve_internal.appointments a where tenant_id='${target}' and id='${booking}'`,
      ),
    );
  const evidence = () =>
    sql(
      `select jsonb_build_array(${["booking_participants", "booking_people_context", "booking_answers", "booking_consent_evidence", "public_booking_receipts"].map((t) => `(select jsonb_agg(to_jsonb(v) order by to_jsonb(v)::text) from reserve_internal.${t} v where tenant_id='${target}' and appointment_id='${booking}')`).join(",")})`,
    );
  const original = read(),
    people = evidence();
  const select = async (date, start_ms, expected = 1) => {
    const day = await ok(
      await rpc(token, "appointment_move_day", {
        target,
        booking,
        expected,
        on_date: date,
      }),
    );
    assert.ok(day.starts.includes(start_ms));
    return {
      target,
      booking,
      expected,
      request_key: randomUUID(),
      service: day.service,
      location: day.location,
      practitioner: day.practitioner,
      review: day.review,
      start_ms,
    };
  };
  const move = async (input, receipt_only = false) => {
    for (let i = 0; i < 4; i++) {
      const r = await rpc(token, "move_scheduled_appointment", {
        ...input,
        receipt_only,
      });
      const body = await r.json();
      if (!["40001", "40P01"].includes(body.code)) return { ok: r.ok, body };
    }
    throw Error("Repeated move contention");
  };
  for (const [offset, channel] of [
    [56, "public"],
    [63, "operator"],
  ]) {
    const p = await proposal(offset),
      decision = await select(p.date, p.start);
    assert.equal(
      (channel === "public"
        ? await submit(await prepare(p), "customer books proposed start")
        : await operator(f, p.start)
      ).ok,
      true,
    );
    const result = await move(decision);
    assert.equal(result.body.message, "capacity_conflict");
    assert.deepEqual(read(), original);
    assert.equal(evidence(), people);
  }
  const overlap = await select(initial.date, initial.start + 20 * 60000),
    out = await move(overlap);
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.deepEqual(await move(overlap, true), out);
  const moved = read();
  assert.equal(moved.booking_source, "PUBLIC_BOOKING");
  assert.ok(moved.origin_principal_id);
  for (const k of [
    "booking_ref",
    "id",
    "staff_id",
    "service_id",
    "location_id",
    "origin_principal_id",
    "booking_source",
    "confirmation",
    "price_minor_units",
    "currency",
    "duration_minutes",
    "buffer_before_minutes",
    "buffer_after_minutes",
  ])
    assert.equal(moved[k], original[k]);
  assert.equal(evidence(), people);
  const p = await proposal(70),
    decision = await select(p.date, p.start, 2),
    ticket = await prepare(p);
  const race = await Promise.all([
    move(decision),
    submit(ticket, "competing public booking and move"),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  assert.equal(
    sql(
      `select count(*) from reserve_internal.appointments where tenant_id='${target}' and staff_id='${decision.practitioner}' and reserve_internal.consumes_capacity(status) and occupied @> ${p.start}::bigint`,
    ),
    "1",
  );
  assert.equal(read().start_ms, race[0].ok ? p.start : overlap.start_ms);
  assert.equal(evidence(), people);
  if (process.argv.includes("--reassignment")) {
    const start = await proposal(50);
    const visit = identity(
      await submit(
        await prepare(start),
        "public origin for practitioner reassignment",
      ),
    );
    const state = () =>
      sql(
        "select to_jsonb(a) from reserve_internal.appointments a where id='" +
          visit +
          "'",
      );
    const persisted = () =>
      sql(
        "select jsonb_build_array(" +
          [
            "booking_participants",
            "booking_people_context",
            "booking_answers",
            "booking_consent_evidence",
            "public_booking_receipts",
          ]
            .map(
              (t) =>
                "(select jsonb_agg(to_jsonb(v) order by to_jsonb(v)::text) from reserve_internal." +
                t +
                " v where appointment_id='" +
                visit +
                "')",
            )
            .join(",") +
          ")",
      );
    const publicEvidence = persisted(),
      origin = JSON.parse(state());
    const choice = async (destination, on_date, expected) =>
      ok(
        await rpc(token, "named_move_day", {
          target,
          booking: visit,
          expected,
          destination,
          on_date,
        }),
      );
    const command = (p, start_ms) => ({
      target,
      booking: visit,
      expected: p.revision,
      request_key: randomUUID(),
      service: p.service,
      location: p.location,
      practitioner: p.practitioner,
      start_ms,
      review: p.review,
    });
    // Temporarily publish the second synthetic practitioner for explicit named selection.
    const visible = (flag) =>
      sql(
        "begin isolation level serializable;update reserve_internal.staff_members set public_visible=" +
          flag +
          " where id='" +
          f.hidden +
          "';commit",
      );
    visible(true);
    try {
      const d = await choice(f.hidden, start.date, 1);
      assert.ok(d.starts.length);
      assert.ok((await move(command(d, d.starts[0]))).ok);
    } finally {
      visible(false);
      f.version = approve(f.target);
    }
    const assigned = JSON.parse(state());
    assert.equal(assigned.staff_id, f.hidden);
    for (const field of [
      "id",
      "booking_ref",
      "origin_principal_id",
      "booking_source",
      "confirmation",
      "price_minor_units",
      "currency",
      "duration_minutes",
      "buffer_before_minutes",
      "buffer_after_minutes",
    ])
      assert.equal(assigned[field], origin[field]);
    assert.equal(persisted(), publicEvidence);
    const before = state();
    for (const [offset, channel] of [
      [51, "public"],
      [52, "operator"],
    ]) {
      const pick = await proposal(offset),
        d = await choice(f.mara, pick.date, 2);
      assert.ok(d.starts.includes(pick.start));
      const taken =
        channel === "public"
          ? await submit(await prepare(pick), "customer wins destination")
          : await operator(f, pick.start);
      assert.ok(taken.ok);
      assert.equal(
        (await move(command(d, pick.start))).body.message,
        "capacity_conflict",
      );
      assert.equal(state(), before);
      assert.equal(persisted(), publicEvidence);
    }
    console.log(
      "PASS public-origin practitioner reassignment, competing public and operator destination bookings, preserved evidence and allocation",
    );
  }
  console.log(
    "PASS genuine public-origin move, immutable people and terms, occupying customer or operator wins, simultaneous public booking and move",
  );
}
