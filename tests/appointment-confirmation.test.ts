import { describe, expect, it, vi } from "vitest";
import {
  commands,
  cancellationReasons,
  decisionFrom,
  mayConfirm,
  mayCheckIn,
  mayStartService,
  mayCompleteService,
} from "../app/lib/appointment-decision";
import { mutateFromWorkspace as mutate } from "../app/lib/workspace-appointment-decision.server";
import type { Detail } from "../app/lib/appointment-detail";

const mutateFromWorkspace = (
  ...args: [
    Request,
    string,
    string,
    boolean,
    (args: object) => Promise<Response>,
  ]
) => mutate(...args, "confirmation");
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
    const response = await mutateFromWorkspace(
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
        await mutateFromWorkspace(request(), target, booking, true, call)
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
          await mutateFromWorkspace(
            request(),
            target,
            booking,
            lookup,
            async () => Response.json(v),
          )
        ).status,
      ).toBe(503);
  });
  it.each(["PENDING", "NOT_REQUIRED", "CONFIRMED", "DECLINED"] as const)(
    "allows scheduled check-in with %s confirmation",
    (confirmation) => {
      const detail = { status: "SCHEDULED", confirmation } as Detail;
      expect(mayCheckIn(caps, detail)).toBe(true);
      for (const status of [
        "CHECKED_IN",
        "IN_PROGRESS",
        "COMPLETED",
        "CANCELLED",
        "NO_SHOW",
      ] as const)
        expect(mayCheckIn(caps, { ...detail, status })).toBe(false);
      for (const remove of caps)
        expect(
          mayCheckIn(
            caps.filter((x) => x !== remove),
            detail,
          ),
        ).toBe(false);
    },
  );
  it.each([false, true])(
    "validates the check-in operation on commit and recovery (%s)",
    async (lookup) => {
      const transport = vi
        .fn()
        .mockResolvedValueOnce(Response.json(receipt))
        .mockResolvedValueOnce(
          Response.json({ ...receipt, operation: "status_changed" }),
        );
      expect(
        (
          await mutate(
            request(),
            target,
            booking,
            lookup,
            transport,
            "check-in",
          )
        ).status,
      ).toBe(503);
      expect(
        await (
          await mutate(
            request(),
            target,
            booking,
            lookup,
            transport,
            "check-in",
          )
        ).json(),
      ).toEqual({ revision: 9 });
      expect(transport.mock.calls).toEqual(
        Array(2).fill([{ target, booking, ...decision, receipt_only: lookup }]),
      );
    },
  );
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
        await mutateFromWorkspace(request(), target, booking, false, call)
      ).json(),
    ).toEqual({ error: "revision_conflict" });
    expect(
      (
        await mutateFromWorkspace(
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
  it.each(["NOT_REQUIRED", "PENDING", "CONFIRMED", "DECLINED"] as const)(
    "starts only a checked-in appointment with %s confirmation",
    (confirmation) => {
      for (const status of [
        "SCHEDULED",
        "CHECKED_IN",
        "IN_PROGRESS",
        "COMPLETED",
        "CANCELLED",
        "NO_SHOW",
      ] as const) {
        const detail = { status, confirmation } as Detail;
        expect(mayStartService(caps, detail)).toBe(status === "CHECKED_IN");
        for (const cap of caps)
          expect(
            mayStartService(
              caps.filter((x) => x !== cap),
              detail,
            ),
          ).toBe(false);
      }
    },
  );
  it.each([true, false])(
    "requires the exact status on start and keeps legacy check-in receipts distinct (%s)",
    async (lookup) => {
      const legacy = { ...receipt, operation: "status_changed" };
      const started = { ...legacy, target_status: "IN_PROGRESS" };
      for (const [operation, body, expected] of [
        ["start-service", legacy, 503],
        ["check-in", started, 503],
        ["start-service", started, 200],
        ["start-service", { ...started, target_status: "CHECKED_IN" }, 503],
      ] as const) {
        const res = await mutate(
          request(),
          target,
          booking,
          lookup,
          async () => Response.json(body),
          operation,
        );
        expect(res.status).toBe(expected);
      }
    },
  );
  it.each(["NOT_REQUIRED", "DECLINED", "PENDING", "CONFIRMED"] as const)(
    "offers completion only in progress with %s confirmation",
    (confirmation) => {
      for (const status of [
        "SCHEDULED",
        "CHECKED_IN",
        "IN_PROGRESS",
        "COMPLETED",
        "NO_SHOW",
        "CANCELLED",
      ] as const) {
        const d = { status, confirmation } as Detail;
        expect(mayCompleteService(caps, d)).toBe(status === "IN_PROGRESS");
        for (const c of caps)
          expect(
            mayCompleteService(
              caps.filter((x) => x !== c),
              d,
            ),
          ).toBe(false);
      }
    },
  );
  it.each([false, true])(
    "validates the exact completion target on write and recovery (%s)",
    async (lookup) => {
      for (const target_status of [
        undefined,
        "CHECKED_IN",
        "IN_PROGRESS",
        "COMPLETED",
      ]) {
        const result = await mutate(
          request(),
          target,
          booking,
          lookup,
          async () =>
            Response.json({
              ...receipt,
              operation: "status_changed",
              target_status,
            }),
          "complete-service",
        );
        expect(result.status).toBe(target_status === "COMPLETED" ? 200 : 503);
      }
    },
  );
});

describe("Workspace cancellation", () => {
  it.each(Object.keys(cancellationReasons))(
    "preserves the exact %s decision on both paths",
    async (reason) => {
      for (const lookup of [false, true]) {
        const input = { ...decision, reason };
        const send = vi
          .fn()
          .mockResolvedValue(
            Response.json({ ...receipt, operation: "cancelled", reason }),
          );
        expect(
          (
            await mutate(
              request(input),
              target,
              booking,
              lookup,
              send,
              "cancel",
            )
          ).status,
        ).toBe(200);
        expect(send).toHaveBeenCalledExactlyOnceWith({
          target,
          booking,
          ...input,
          receipt_only: lookup,
        });
        for (const wrong of [undefined, "wrong"]) {
          const call = async () =>
            Response.json({
              ...receipt,
              operation: "cancelled",
              reason: wrong,
            });
          expect(
            (
              await mutate(
                request(input),
                target,
                booking,
                lookup,
                call,
                "cancel",
              )
            ).status,
          ).toBe(503);
        }
      }
    },
  );
  it.each([
    {},
    { reason: "" },
    { reason: "free text" },
    { reason: "OTHER", note: "extra" },
  ])(
    "rejects invalid cancellation without a database call %j",
    async (fields) => {
      const call = vi.fn();
      expect(
        (
          await mutate(
            request({ ...decision, ...fields }),
            target,
            booking,
            true,
            call,
            "cancel",
          )
        ).status,
      ).toBe(400);
      expect(call).not.toHaveBeenCalled();
    },
  );
  it("uses cancellation authority independently of update authority", () => {
    const allowed = [
      "tenant.read",
      "appointments.read_all",
      "appointments.cancel_all",
    ];
    for (const status of [
      "SCHEDULED",
      "CHECKED_IN",
      "IN_PROGRESS",
      "COMPLETED",
      "NO_SHOW",
      "CANCELLED",
    ] as const) {
      const detail = { status } as Detail;
      expect(commands.cancel.allowed(allowed, detail)).toBe(
        status === "SCHEDULED",
      );
      expect(commands.cancel.allowed(caps, detail)).toBe(false);
      for (const cap of allowed)
        expect(
          commands.cancel.allowed(
            allowed.filter((x) => x !== cap),
            detail,
          ),
        ).toBe(false);
    }
  });
});

describe("Workspace no-show", () => {
  it.each([undefined, false, true])(
    "requires authoritative timing eligibility (%s)",
    (eligible) => {
      const scheduled = {
        status: "SCHEDULED",
        noShowEligible: eligible,
      } as Detail;
      const allowed = commands["no-show"].allowed;
      expect(allowed(caps, scheduled)).toBe(eligible === true);
      expect(allowed(caps, { ...scheduled, status: "CHECKED_IN" })).toBe(false);
      expect(
        allowed(
          ["tenant.read", "appointments.read_all", "appointments.cancel_all"],
          scheduled,
        ),
      ).toBe(false);
    },
  );
  it.each([false, true])(
    "checks the exact no-show receipt during lookup=%s",
    async (lookup) => {
      for (const target_status of [
        undefined,
        "CHECKED_IN",
        "IN_PROGRESS",
        "COMPLETED",
        "NO_SHOW",
      ]) {
        const response = await mutate(
          request(),
          target,
          booking,
          lookup,
          async () =>
            Response.json({
              ...receipt,
              operation: "status_changed",
              target_status,
            }),
          "no-show",
        );
        expect(response.status).toBe(target_status === "NO_SHOW" ? 200 : 503);
      }
    },
  );
  it("returns a definitive timing rejection and rejects caller-supplied clocks", async () => {
    const call = vi.fn(async () =>
      Response.json({ message: "too_early" }, { status: 409 }),
    );
    const response = await mutate(
      request(),
      target,
      booking,
      false,
      call,
      "no-show",
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "too_early" });
    expect(
      (
        await mutate(
          request({ ...decision, now_ms: 0 }),
          target,
          booking,
          false,
          call,
          "no-show",
        )
      ).status,
    ).toBe(400);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
