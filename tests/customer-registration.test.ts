import { describe, expect, it, vi } from "vitest";
import { customerRegistration } from "../app/lib/customer-registration.server";
import {
  profileShape,
  registrationKey,
  reviewed,
  registered,
} from "../app/lib/customer-registration";
import {
  accessStatus,
  type WorkspaceTenant,
} from "../app/lib/workspace-context";
const id = "12345678-1234-4234-a234-123456789012",
  key = { request_key: id, review: "d".repeat(64) },
  p = { given_name: "A", surname: "B", email: null, telephone: null };
const receipt = {
  request_key: id,
  customer_id: id,
  registered_at: "2026-11-28T09:00:00Z",
};
describe("tenant customer registration", () => {
  it("admits a registrar with independent tenant access", () => {
    for (const [caps, status] of [
      [["tenant.read", "customers.create"], 200],
      [["customers.create"], 403],
      [["tenant.read", "customers.update"], 403],
    ] as const)
      expect(
        accessStatus(
          { status: "ACTIVE", capabilities: [...caps] } as WorkspaceTenant,
          "booking",
        ),
      ).toBe(status);
  });
  it("admits only two opaque values to the recovery journal", () => {
    expect(registrationKey(key)).toBe(true);
    expect(registrationKey({ ...key, email: "x" })).toBe(false);
    expect(registrationKey({ ...key, review: "guess" })).toBe(false);
  });
  it("rejects unauthorized disclosure fields and malformed receipts", () => {
    expect(reviewed({ profile: p, review: key.review, matches: null })).toBe(
      true,
    );
    expect(
      reviewed({
        profile: p,
        review: key.review,
        matches: [
          {
            id,
            label: "A B",
            phone_suffix: null,
            name_match: true,
            email_match: false,
            phone_match: false,
            email: "secret",
          },
        ],
      }),
    ).toBe(false);
    expect(registered({ ...receipt, telephone: "unexpected" }, id)).toBe(false);
    expect(profileShape({ ...p, verified: true })).toBe(false);
  });
  it("keeps a missing receipt read-only and private", async () => {
    const call = vi.fn(async () => Response.json({ recorded: false }));
    const r = await customerRegistration(id, "register-receipt", key, call);
    expect(call).toHaveBeenCalledWith("registration_receipt", {
      target: id,
      ...key,
    });
    expect(await r.json()).toEqual({ recorded: false });
    expect(r.headers.get("Cache-Control")).toMatch(/no-store/);
  });
  it("recovers serialization failures under the reviewed key", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "40001" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json(receipt));
    const r = await customerRegistration(
      id,
      "register",
      { ...key, profile: p },
      call,
    );
    expect(await r.json()).toEqual(receipt);
    expect(call.mock.calls[0]).toEqual(call.mock.calls[1]);
  });
  it("rejects unexpected or sensitive fields in submissions and API responses", async () => {
    const call = vi.fn(async () =>
      Response.json({ ...receipt, email: "secret" }),
    );
    expect(
      (
        await customerRegistration(
          id,
          "register",
          { ...key, profile: p, actor: id },
          call,
        )
      ).status,
    ).toBe(400);
    expect(call).not.toHaveBeenCalled();
    const r = await customerRegistration(
      id,
      "register",
      { ...key, profile: p },
      call,
    );
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain("secret");
  });
});
