import { describe, it, expect, vi } from "vitest";
import { workspaceContacts } from "../app/lib/customer-contacts.server";
import {
  contacts,
  contactReceipt,
  decision,
} from "../app/lib/customer-contacts";
import {
  accessStatus,
  type WorkspaceTenant,
} from "../app/lib/workspace-context";
const id = "12345678-1234-4234-a234-123456789012",
  d = { customer: id, expected: 1, request_key: id, review: "a".repeat(64) },
  values = { email: null, telephone: "+27821112222" };
const result = {
  customer: id,
  revision: 2,
  request_key: id,
  changed_at: "2026-11-28T09:00:00Z",
  email_changed: false,
  telephone_changed: true,
};
const req = (body: unknown) =>
  new Request("https://reserve.test/api/workspace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
describe("Customer contact management", () => {
  it("admits active tenant-wide readers independently of booking and registration", () => {
    for (const [caps, status] of [
      [["tenant.read", "customers.read_all"], 200],
      [["tenant.read", "customers.update"], 403],
      [["tenant.read", "appointments.create", "customers.read_assigned"], 403],
      [["customers.read_all"], 403],
    ] as const)
      expect(
        accessStatus(
          { status: "ACTIVE", capabilities: [...caps] } as WorkspaceTenant,
          "clients",
        ),
      ).toBe(status);
  });
  it("requires both explicit contact fields and an opaque-only recovery decision", () => {
    expect(contacts(values)).toBe(true);
    expect(contacts({ email: null })).toBe(false);
    expect(contacts({ ...values, name: "x" })).toBe(false);
    expect(decision(d)).toBe(true);
    expect(decision({ ...d, ...values })).toBe(false);
  });
  it("rejects mismatched and over-disclosing receipts", () => {
    expect(contactReceipt(result, d)).toBe(true);
    expect(contactReceipt({ ...result, email: "extra" }, d)).toBe(false);
    expect(contactReceipt({ ...result, revision: 3 }, d)).toBe(false);
  });
  it("calls only the receipt reader when recovering", async () => {
    const fn = vi.fn(async () =>
      Response.json({ recorded: false, obsolete: false }),
    );
    const r = await workspaceContacts(req(d), id, "receipt", fn);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toContain("no-store");
    expect(fn).toHaveBeenCalledWith("contact_receipt", { target: id, ...d });
  });
  it("keeps exact parameters on a serialization retry", async () => {
    const fn = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "40001" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json(result));
    expect(
      await (
        await workspaceContacts(
          req({ ...d, contacts: values }),
          id,
          "commit",
          fn,
        )
      ).json(),
    ).toEqual(result);
    expect(fn.mock.calls[0]).toEqual(fn.mock.calls[1]);
  });
  it("redacts and classifies cancellation, failure, contention and transport loss", async () => {
    for (const [call, reason] of [
      [
        async () =>
          Response.json(
            { message: "sensitive", code: "57014" },
            { status: 503 },
          ),
        "database_cancelled",
      ],
      [
        async () => Response.json({ code: "40P01" }, { status: 409 }),
        "serialization_exhausted",
      ],
      [
        async () => {
          throw Error("sensitive");
        },
        "transport_unconfirmed",
      ],
      [
        async () => Response.json({ details: "sensitive" }, { status: 500 }),
        "dependency_unavailable",
      ],
    ] as const) {
      const r = await workspaceContacts(
        req({ ...d, contacts: values }),
        id,
        "commit",
        call,
      );
      expect(await r.json()).toEqual({ error: reason });
    }
  });
  it("rejects unrecognized commands, profile fields and unscoped contact disclosure", async () => {
    const fn = vi.fn(async () =>
      Response.json([
        { id, label: "someone", phone_suffix: null, email: "unexpected" },
      ]),
    );
    expect(
      (
        await workspaceContacts(
          req({ ...d, contacts: { email: null } }),
          id,
          "commit",
          fn,
        )
      ).status,
    ).toBe(400);
    expect(fn).not.toHaveBeenCalled();
    expect(
      (
        await workspaceContacts(
          req({ search: "someone", after_id: null }),
          id,
          "search",
          fn,
        )
      ).status,
    ).toBe(503);
  });
});
