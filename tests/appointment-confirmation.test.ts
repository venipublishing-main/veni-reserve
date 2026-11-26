import { describe, expect, it, vi } from "vitest";
import { decisionFrom, mayConfirm } from "../app/lib/appointment-confirmation";
import { confirmFromWorkspace } from "../app/lib/workspace-confirmation.server";
import type { Detail } from "../app/lib/appointment-detail";

const target = "ad3e4d4f-e0a0-44e1-9996-03307bbdfcce",
  booking = "de200656-3fab-4522-8d76-ad08302e7d7e";
const decision = {
  expected: 8,
  request_key: "b1f91ac1-cd53-42e8-8aad-12264fd36daa",
};
const receipt = {
  appointment_id: booking,
  revision: 9,
  operation: "confirmation_changed",
};
const request = (body: object = decision) =>
  new Request("https://example.invalid/", {
    method: "POST",
    body: JSON.stringify(body),
  });
const caps = [
  "tenant.read",
  "appointments.read_all",
  "appointments.update_all",
];
describe("Workspace confirmation", () => {
  it.each([
    {},
    { ...decision, expected: 0 },
    { ...decision, expected: 1.5 },
    { ...decision, request_key: "bad" },
    { ...decision, new_confirmation: "DECLINED" },
    { ...decision, target },
  ])("rejects malformed or over-broad command %o", (input) =>
    expect(decisionFrom(input)).toBeNull(),
  );
  it("limits the action to pending, capacity-consuming, all-scope appointments", () => {
    const detail = { status: "SCHEDULED", confirmation: "PENDING" } as Detail;
    for (const status of ["SCHEDULED", "CHECKED_IN", "IN_PROGRESS"] as const)
      expect(mayConfirm(caps, { ...detail, status })).toBe(true);
    for (const status of ["CANCELLED", "NO_SHOW", "COMPLETED"] as const)
      expect(mayConfirm(caps, { ...detail, status })).toBe(false);
    for (const confirmation of [
      "NOT_REQUIRED",
      "CONFIRMED",
      "DECLINED",
    ] as const)
      expect(mayConfirm(caps, { ...detail, confirmation })).toBe(false);
    for (const cap of caps)
      expect(
        mayConfirm(
          caps.filter((c) => c !== cap).concat("appointments.read_own"),
          detail,
        ),
      ).toBe(false);
  });
  it("projects only the authenticated receipt revision and retries a serialization abort with the identical key", async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "40001" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...receipt, secret: "excluded" }));
    const response = await confirmFromWorkspace(
      request(),
      target,
      booking,
      false,
      transport,
    );
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ revision: 9 });
    expect(transport.mock.calls).toEqual(
      Array(2).fill([{ target, booking, ...decision, receipt_only: false }]),
    );
  });
  it("never issues a write on a missing receipt", async () => {
    const call = vi.fn().mockResolvedValue(Response.json({ recorded: false }));
    expect(
      await (
        await confirmFromWorkspace(request(), target, booking, true, call)
      ).json(),
    ).toEqual({ recorded: false });
    expect(call).toHaveBeenCalledExactlyOnceWith({
      target,
      booking,
      ...decision,
      receipt_only: true,
    });
  });
  it.each([
    {},
    { ...receipt, appointment_id: target },
    { ...receipt, revision: 10 },
    { ...receipt, operation: "cancelled" },
  ])("keeps an unverifiable reply uncertain", async (v) => {
    for (const lookup of [false, true])
      expect(
        (
          await confirmFromWorkspace(
            request(),
            target,
            booking,
            lookup,
            async () => Response.json(v),
          )
        ).status,
      ).toBe(503);
  });
  it("preserves a definitive conflict and rejects non-POST commands", async () => {
    const call = vi
      .fn()
      .mockResolvedValue(
        Response.json(
          { code: "PT409", message: "revision_conflict" },
          { status: 409 },
        ),
      );
    expect(
      await (
        await confirmFromWorkspace(request(), target, booking, false, call)
      ).json(),
    ).toEqual({ error: "revision_conflict" });
    expect(
      (
        await confirmFromWorkspace(
          new Request("https://example.invalid"),
          target,
          booking,
          false,
          call,
        )
      ).status,
    ).toBe(405);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
