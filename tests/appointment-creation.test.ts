import type { BookingForm } from "../app/lib/assisted-booking";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BookingRequirements } from "../app/features/site/booking-requirements";
import { describe, expect, it, vi } from "vitest";
import {
  creationDecision,
  creationReceipt,
} from "../app/lib/appointment-creation";
import { workspaceCreation } from "../app/lib/workspace-creation.server";
import {
  accessStatus,
  workspaceRoute,
  type WorkspaceTenant,
} from "../app/lib/workspace-context";
const id = "12345678-1234-4234-a234-123456789012",
  review = "1234567890." + "b".repeat(64);
const d = {
  customer: id,
  service: id,
  location: id,
  practitioner: id,
  start_ms: 60000,
  request_key: id,
  review,
};
const receipt = {
  appointment_id: id,
  staff_id: id,
  start_ms: 60000,
  booking_ref: "VR-" + "A".repeat(20),
};
const request = (data: object) =>
  new Request("https://reserve.test/api/workspace", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
  });
describe("workspace operator creation", () => {
  it("accepts only an exact identified, reviewed, whole-minute decision", () => {
    expect(creationDecision(d)).toEqual(d);
    for (const bad of [
      { ...d, start_ms: 1 },
      { ...d, customer: null },
      { ...d, review: "x" },
      { ...d, price: 100 },
    ])
      expect(creationDecision(bad)).toBeNull();
    expect(creationReceipt({ ...receipt, price: 100 }, d)).toEqual(receipt);
    expect(creationReceipt({ ...receipt, staff_id: "other" }, d)).toBeNull();
  });
  const evidenceProof =
    "3.1234567890." + Array(3).fill("a".repeat(64)).join(".");
  const assisted = { ...d, review: evidenceProof };
  it("keeps only assignment identifiers, operation key and protected offer in recovery storage", () => {
    expect(creationDecision(assisted)).toEqual(assisted);
    expect(
      creationDecision({
        ...assisted,
        capture: { destination: "sky@example.invalid" },
      }),
    ).toBeNull();
  });
  it("routes assisted receipt lookup without supplying or requesting evidence", async () => {
    const r = await workspaceCreation(
      request(assisted),
      id,
      "receipt",
      async (name, args) => {
        expect(name).toBe("commit_assisted_creation");
        expect(args).toEqual({
          target: id,
          ...assisted,
          capture: null,
          receipt_only: true,
        });
        return Response.json(receipt);
      },
    );
    expect(await r.json()).toEqual(receipt);
    expect(r.headers.get("Cache-Control")).toContain("no-store");
  });
  it("requires re-entry for an assisted commit and rejects capture on legacy offers", async () => {
    for (const decision of [assisted, { ...d, capture: {} }]) {
      const r = await workspaceCreation(request(decision), id, "commit", () => {
        throw Error("Unexpected database call");
      });
      expect(r.status).toBe(400);
    }
  });
  it("closes only a database-confirmed expired attempt or returns the original receipt", async () => {
    for (const v of [{ expired: true }, receipt]) {
      const r = await workspaceCreation(
        request(assisted),
        id,
        "close-expired",
        async (name, args) => {
          expect(name).toBe("commit_assisted_creation");
          expect(args).toEqual({
            target: id,
            ...assisted,
            capture: null,
            receipt_only: false,
          });
          return Response.json(v);
        },
      );
      expect(await r.json()).toEqual(v);
    }
  });
  it("bounds the discovery projection and excludes private database response fields", async () => {
    const query = { customer: id, service: id, location: id };
    const form = {
      items: [
        {
          id,
          revision: 1,
          family: "question",
          kind: "yes_no",
          wording: "Synthetic",
          required: true,
          channels: ["telephone"],
          rules: {},
        },
      ],
      version: "a".repeat(64),
      contact: "email",
    };
    const r = await workspaceCreation(
      request(query),
      id,
      "requirements",
      async () =>
        Response.json({
          ...form,
          destination: "private",
          items: [{ ...form.items[0], answer: true }],
        }),
    );
    expect(await r.json()).toEqual(form);
    const bad = await workspaceCreation(
      request(query),
      id,
      "requirements",
      async () =>
        Response.json({ ...form, items: Array(25).fill(form.items[0]) }),
    );
    expect(bad.status).toBe(503);
  });
  it("starts an optional multiple-choice response empty and restores only supplied selections", () => {
    const form: BookingForm = {
      version: "a".repeat(64),
      contact: "email",
      items: [
        {
          id,
          revision: 1,
          family: "question",
          kind: "multiple_choice",
          required: false,
          wording: "Arrival arrangements",
          channels: ["telephone"],
          rules: { options: [{ id: "desk", label: "Call desk" }] },
        },
      ],
    };
    const error = vi.spyOn(globalThis.console, "error");
    try {
      const render = (selected: string[]) =>
        renderToStaticMarkup(
          createElement(BookingRequirements, {
            form,
            initial: {
              version: form.version,
              channel: "telephone",
              destination: "",
              responses: selected.length
                ? [{ key: "item_" + id + "_1", value: selected }]
                : [],
            },
            busy: false,
            submit: () => {},
            label: "Review appointment",
          }),
        );
      expect(render([])).not.toMatch(/<option[^>]*value="desk"[^>]*selected/);
      expect(render(["desk"])).toMatch(/<option[^>]*value="desk"[^>]*selected/);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
  it("scopes booking access independently of editing and cancellation", () => {
    expect(workspaceRoute("/app/tenants/" + id + "/booking")?.page).toBe(
      "booking",
    );
    for (const [cap, expected] of [
      ["appointments.create", 200],
      ["appointments.cancel_all", 403],
      ["appointments.update_all", 403],
    ] as const) {
      expect(
        accessStatus(
          {
            status: "ACTIVE",
            capabilities: ["tenant.read", cap],
          } as WorkspaceTenant,
          "booking",
        ),
      ).toBe(expected);
    }
  });
  it("uses receipt-only lookup on a missing exact decision", async () => {
    const response = await workspaceCreation(
      request(d),
      id,
      "receipt",
      async (name, args) => {
        expect(name).toBe("commit_creation");
        expect(args).toEqual({ target: id, ...d, receipt_only: true });
        return Response.json({ recorded: false });
      },
    );
    expect(await response.json()).toEqual({ recorded: false });
  });
  it("retries the same key and suppresses unverified success", async () => {
    const seen: object[] = [];
    const r = await workspaceCreation(
      request(d),
      id,
      "commit",
      async (_, args) => {
        seen.push(args);
        return seen.length === 1
          ? Response.json({ code: "40001" }, { status: 409 })
          : Response.json({ ...receipt, start_ms: 0 });
      },
    );
    expect(seen).toEqual(
      Array(2).fill({ target: id, ...d, receipt_only: false }),
    );
    expect(r.status).toBe(503);
  });
  it("bounds exact searches and projects only customer identifiers", async () => {
    const query = { search: "Morgan Vale", after_id: null };
    const r = await workspaceCreation(
      request(query),
      id,
      "customers",
      async () =>
        Response.json([
          {
            id,
            label: "Morgan Vale",
            phone_suffix: null,
            email: "secret",
            price: 12,
          },
        ]),
    );
    expect(await r.json()).toEqual([
      { id, label: "Morgan Vale", phone_suffix: null },
    ]);
    expect(
      (
        await workspaceCreation(
          request({ ...query, search: "a" }),
          id,
          "customers",
          () => {
            throw Error();
          },
        )
      ).status,
    ).toBe(400);
  });
});
