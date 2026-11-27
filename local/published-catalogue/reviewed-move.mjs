import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { changeOperatorAppointment } from "../../app/lib/operator-appointment.server.ts";
import { ok, rpc } from "../practitioner-schedules/fixture.mjs";

// Prepare before a competing booking starts, so both writers contend for the reviewed instant.
export async function reviewTimeOnly(f, booking, expected, on_date, start_ms) {
  const subject = { target: f.target, booking, expected };
  const day = await ok(
    await rpc(f.token, "appointment_move_day", { ...subject, on_date }),
  );
  assert.ok(day.starts.includes(start_ms));
  const args = {
    ...subject,
    request_key: randomUUID(),
    start_ms,
    practitioner: day.practitioner,
    service: day.service,
    location: day.location,
  };
  return () =>
    changeOperatorAppointment(
      () =>
        rpc(f.token, "move_scheduled_appointment", {
          ...args,
          review: day.review,
          receipt_only: false,
        }),
      { operation: "rescheduled", args: { ...args, selection: "NAMED" } },
    );
}
