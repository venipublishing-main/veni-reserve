import { describe, expect, it, vi } from "vitest";
import {
  configuration,
  decision,
  effective,
  recorded,
  reviewed,
  setting,
} from "../app/lib/booking-admission";
import { workspaceBookingAdmission } from "../app/lib/booking-admission.server";
const id = "bd48ce33-74e3-49a3-bbb7-89b208190745",
  proof = "a".repeat(64);
const proposed = { mode: "STAFF_ONLY", suspended: true } as const;
const command = {
  request_key: id,
  expected: 1,
  proposal: proposed,
  review: proof,
};
const previous = { mode: "INSTANT", suspended: false };
const cfg = {
  business: {
    default_mode: "STAFF_ONLY",
    suspended: false,
    effective: "STAFF_ONLY",
    service_mode: null,
    revision: 0,
  },
  history: [],
  services: [],
  more: false,
};
describe("Booking admission", () => {
  it("resolves inherited, overridden and suspended public modes", () => {
    expect(effective("STAFF_ONLY", null, false)).toBe("Staff only");
    expect(effective("INSTANT", "APPROVAL_REQUIRED", false)).toBe(
      "Approval required",
    );
    expect(effective("STAFF_ONLY", "INSTANT", true)).toBe("Suspended");
  });
  it("allows explicit inheritance only on a scoped service", () => {
    expect(setting({ service: id, mode: null })).toBe(true);
    expect(setting({ mode: null, suspended: false })).toBe(false);
    expect(setting({ service: id, mode: "INSTANT", suspended: false })).toBe(
      false,
    );
  });
  it("checks bounded configuration against the effective mode", () => {
    expect(configuration(cfg)).toBe(true);
    expect(
      configuration({ ...cfg, business: { ...cfg.business, suspended: true } }),
    ).toBe(false);
    expect(
      configuration({
        ...cfg,
        services: Array(21).fill({ id, name: "Studio", override: null }),
      }),
    ).toBe(false);
  });
  it("binds reviewed state and receipts to the exact confirmed operation", () => {
    expect(decision(command)).toBe(true);
    expect(
      reviewed({ previous, proposed, review: proof, revision: 1 }, command),
    ).toBe(true);
    expect(
      reviewed(
        { previous, proposed: previous, review: proof, revision: 1 },
        command,
      ),
    ).toBe(false);
    const receipt = {
      previous,
      proposed,
      revision: 2,
      request_key: id,
      actor: id,
      membership: id,
      at: "2026-12-02T17:00:00Z",
      recorded: true,
    };
    expect(recorded(receipt, command)).toBe(true);
    expect(recorded({ ...receipt, revision: 3 }, command)).toBe(false);
  });
  it("returns an uncertain transport outcome without inventing a receipt", async () => {
    const req = new Request("https://reserve.example.test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    });
    const call = vi.fn(async () => Response.json({ recorded: true }));
    const response = await workspaceBookingAdmission(req, id, "commit", call);
    expect(response.status).toBe(503);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
