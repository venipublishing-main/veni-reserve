import { describe, expect, it, vi } from "vitest";
import {
  commands,
  decisionFrom,
  receiptMatches,
} from "../app/lib/appointment-decision";
import {
  isMove,
  projectMoveDay,
  projectMovePractitioners,
  validMoveDate,
} from "../app/lib/appointment-move";
import type { Detail } from "../app/lib/appointment-detail";
import { mutateFromWorkspace } from "../app/lib/workspace-appointment-decision.server";

const booking = "de200656-3fab-4522-8d76-ad08302e7d7e",
  target = "ad3e4d4f-e0a0-44e1-9996-03307bbdfcce";
const move = {
  service: target,
  location: booking,
  practitioner: target,
  start_ms: Date.parse("2026-11-02T14:30Z"),
  review: "c".repeat(64),
};
const decision = {
  expected: 2,
  request_key: "b1f91ac1-cd53-42e8-8aad-12264fd36daa",
  move,
};
const display = {
  service_name: "Consultation",
  staff_name: "Operator",
  location_name: "Office",
  practitioner_timezone: "America/New_York",
  location_timezone: "UTC",
  duration_minutes: 30,
  buffer_before_minutes: 5,
  buffer_after_minutes: 10,
  notice_minutes: 5,
  horizon_days: 21,
  grid_minutes: 15,
};
const proposal = {
  date: "2026-11-02",
  revision: 2,
  timezone: "America/New_York",
  business_timezone: "Africa/Johannesburg",
  ...move,
  starts: [move.start_ms],
  original: display,
  proposed: display,
};
const receipt = {
  appointment_id: booking,
  revision: 3,
  operation: "rescheduled",
  ...move,
};
const request = () =>
  new Request("https://example.invalid", {
    method: "POST",
    body: JSON.stringify(decision),
  });
describe("workspace appointment rescheduling", () => {
  it("journals the exact decision and rejects extra or imprecise inputs", () => {
    expect(decisionFrom(decision, "reschedule")).toEqual(decision);
    expect(
      decisionFrom({ ...decision, customer: "private" }, "reschedule"),
    ).toBeNull();
    for (const invalid of [
      { ...move, start_ms: move.start_ms + 1 },
      { ...move, practitioner: null },
      { ...move, review: "short" },
      { ...move, customer: "private" },
    ])
      expect(isMove(invalid)).toBe(false);
  });
  it("only presents the action for scheduled appointments with independent schedule authority", () => {
    const caps = [
      "tenant.read",
      "appointments.read_all",
      "appointments.update_all",
      "availability.manage_all",
    ];
    const detail = { status: "SCHEDULED" } as Detail;
    expect(commands.reschedule.allowed(caps, detail)).toBe(true);
    for (const missing of caps)
      expect(
        commands.reschedule.allowed(
          caps
            .filter((c) => c !== missing)
            .concat("appointments.cancel_all", "appointments.read_own"),
          detail,
        ),
      ).toBe(false);
    expect(
      commands.reschedule.allowed(caps, { ...detail, status: "CHECKED_IN" }),
    ).toBe(false);
  });
  it("rejects invalid civil dates and accepts leap days", () => {
    for (const invalid of [
      "2026-02-29",
      "2026-02-31",
      "2026-1-01",
      "2101-01-01",
    ])
      expect(validMoveDate(invalid)).toBe(false);
    expect(validMoveDate("2028-02-29")).toBe(true);
  });
  it("projects only operational fields", () => {
    const projected = projectMoveDay(
      {
        ...proposal,
        customers: ["private"],
        proposed: { ...display, price_minor_units: 100 },
      },
      2,
      proposal.date,
    );
    expect(projected.proposed).toEqual(display);
    expect(projected).not.toHaveProperty("customers");
    expect(projected).not.toHaveProperty("start_ms");
  });
  it("rejects stale, malformed and ambiguous projections", () => {
    for (const invalid of [
      { revision: 3 },
      { date: "2026-11-04" },
      { starts: [move.start_ms, move.start_ms] },
      { timezone: "invalid-zone" },
      { proposed: null },
      { starts: [] },
    ])
      expect(() =>
        projectMoveDay({ ...proposal, ...invalid }, 2, proposal.date),
      ).toThrow();
    expect(
      projectMoveDay(
        { ...proposal, starts: [], proposed: null, review: null },
        2,
        null,
      ).starts,
    ).toEqual([]);
  });
  it("verifies every fixed assignment field, instant and review on receipt recovery", () => {
    expect(
      receiptMatches(receipt, booking, 2, "reschedule", undefined, move),
    ).toBe(true);
    for (const key of Object.keys(move))
      expect(
        receiptMatches(
          { ...receipt, [key]: null },
          booking,
          2,
          "reschedule",
          undefined,
          move,
        ),
      ).toBeFalsy();
  });
  it.each([false, true])(
    "transmits only the exact reviewed decision and projects the receipt (%s)",
    async (lookup) => {
      const call = vi
        .fn()
        .mockResolvedValue(Response.json({ ...receipt, secret: "private" }));
      const result = await mutateFromWorkspace(
        request(),
        target,
        booking,
        lookup,
        call,
        "reschedule",
      );
      expect(await result.json()).toEqual({ revision: 3 });
      expect(call).toHaveBeenCalledExactlyOnceWith({
        target,
        booking,
        expected: 2,
        request_key: decision.request_key,
        ...move,
        receipt_only: lookup,
      });
      expect(result.headers.get("cache-control")).toBe("no-store");
    },
  );
  it("reports missing receipts without attempting a new move", async () => {
    const call = vi.fn().mockResolvedValue(Response.json({ recorded: false }));
    expect(
      await (
        await mutateFromWorkspace(
          request(),
          target,
          booking,
          true,
          call,
          "reschedule",
        )
      ).json(),
    ).toEqual({ recorded: false });
    expect(call.mock.calls[0][0].receipt_only).toBe(true);
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("Destination practitioner disclosure", () => {
  const roster = {
    current: booking,
    revision: 2,
    practitioners: [{ id: target, label: "Morgan Vale" }],
  };
  it("projects only operational names and identifiers", () => {
    expect(
      projectMovePractitioners(
        {
          ...roster,
          private: "omit",
          practitioners: [{ ...roster.practitioners[0], email: "omit" }],
        },
        2,
      ),
    ).toEqual(roster);
  });
  it("preserves distinct identities with matching labels", () => {
    const identical = [
      ...roster.practitioners,
      { id: decision.request_key, label: "Morgan Vale" },
    ];
    expect(
      projectMovePractitioners({ ...roster, practitioners: identical }, 2)
        .practitioners,
    ).toEqual(identical);
  });
  it.each([
    { revision: 1 },
    { current: "invalid" },
    { practitioners: [{ id: booking, label: "current" }] },
    { practitioners: [...roster.practitioners, ...roster.practitioners] },
    { practitioners: [{ id: target, label: "  " }] },
  ])("rejects malformed or stale choices", (patch) => {
    expect(() =>
      projectMovePractitioners({ ...roster, ...patch }, 2),
    ).toThrow();
  });
});
