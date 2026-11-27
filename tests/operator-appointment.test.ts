import { describe, expect, it, vi } from "vitest";
import { changeOperatorAppointment, type AppointmentChange } from "../app/lib/operator-appointment.server.ts";

const args = { target: "20000000-0000-4000-8000-000000000001", booking: "20000000-0000-4000-8000-000000000002",
  expected: 3, request_key: "20000000-0000-4000-8000-000000000003", reason: "CUSTOMER_REQUEST" } as const;
const change: AppointmentChange = { operation: "cancelled", args };
const receipt = { appointment_id: args.booking, revision: 4, operation: "cancelled" };
const response = (body: unknown, status = 200) => Response.json(body, { status });

describe("operator lifecycle transport", () => {
  it("retries an aborted transaction with the identical command and key", async () => {
    const call = vi.fn().mockResolvedValueOnce(response({ code: "40001" }, 409)).mockResolvedValueOnce(response(receipt));
    expect(await changeOperatorAppointment(call, change)).toEqual({ ok: true, receipt });
    expect(call.mock.calls).toEqual([["cancel_operator_appointment", args], ["cancel_operator_appointment", args]]);
  });
  it("returns a definitive review requirement on an unmatched historical move", async () => {
    const move = {target:args.target,booking:args.booking,expected:1,request_key:args.request_key,
      start_ms:0,service:null,location:null,selection:"NO_PREFERENCE" as const,practitioner:null};
    const call = vi.fn(async () => response({message:"reviewed_rescheduling_required"},409));
    expect(await changeOperatorAppointment(call,{operation:"rescheduled",args:move})).toEqual({
      ok:false,reason:"reviewed_rescheduling_required",
    });
    expect(call).toHaveBeenCalledExactlyOnceWith("reschedule_operator_appointment",move);
  });
  it("bounds retries on a deadlock", async () => {
    const call = vi.fn(async () => response({ code: "40P01" }, 409));
    expect(await changeOperatorAppointment(call, change)).toEqual({ ok: false, reason: "retry_exhausted" });
    expect(call).toHaveBeenCalledTimes(3);
  });
  it("preserves an ambiguous network outcome for explicit reconciliation", async () => {
    const call = vi.fn().mockRejectedValue(new Error("lost response"));
    expect(await changeOperatorAppointment(call, change)).toEqual({ ok: false, reason: "outcome_unknown" });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it.each([{ ...receipt, revision: 3 },{ ...receipt, operation: "rescheduled" },{ ...receipt, appointment_id: args.target }])(
    "rejects a mismatched receipt", async (bad) => {
      expect(await changeOperatorAppointment(async () => response(bad), change)).toEqual({ ok: false, reason: "outcome_unknown" });
    });
  it("surfaces stale revision separately and suppresses unexpected diagnostics", async () => {
    for (const [message, reason] of [["revision_conflict","revision_conflict"],["private diagnostic","outcome_unknown"]]) {
      expect(await changeOperatorAppointment(async () => response({ message }, 409), change)).toEqual({ ok: false, reason });
    }
  });
});
