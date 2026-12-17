import { describe, expect, it, vi } from "vitest";
import { workspaceActivation } from "../app/lib/workspace-activation.server";
import {
  isWorkspaceStatus,
  trialDeadline,
} from "../app/features/site/workspace-activation";

const tenant = "00000000-0000-4000-8000-000000000002";
const command = {
  action: "apply",
  label: "Synthetic Optics",
  account_id: null,
  first_seat: null,
  second_seat: null,
  operation: tenant,
};
const url =
  "https://reserve.example.invalid/api/workspace/tenants/" + tenant + "/setup";
const submit = (payload: object) =>
  new Request(url, { method: "POST", body: JSON.stringify(payload) });
describe("private workspace setup", () => {
  it("displays a verified trial deadline and accepts status from the preceding release", () => {
    const status = {
      phase: "open",
      organisation_name: "Synthetic",
      accounts: [],
      seats: [],
    };
    expect(isWorkspaceStatus(status)).toBe(true);
    expect(
      isWorkspaceStatus({
        ...status,
        trial_expires_at: "2026-12-28T10:00:00Z",
      }),
    ).toBe(true);
    expect(
      isWorkspaceStatus({ ...status, trial_expires_at: "unverified" }),
    ).toBe(false);
  });
  it("renders the same absolute deadline across midnight in the business zone", () => {
    const instant = "2026-12-31T23:30:00.123456Z";
    expect(trialDeadline(instant, "Africa/Johannesburg")).toMatch(
      /01 January 2027.*01:30:00\.123456 GMT\+02:00 \(Africa\/Johannesburg\)/,
    );
    expect(trialDeadline(instant, "UTC")).toMatch(
      /31 December 2026.*23:30:00\.123456 GMT(?:\+00:00)? \(UTC\)/,
    );
    const status = {
      phase: "paused_setup",
      organisation_name: "Synthetic",
      accounts: [],
      seats: [],
    };
    expect(isWorkspaceStatus(status)).toBe(true);
    expect(
      isWorkspaceStatus({ ...status, business_timezone: "Missing/Zone" }),
    ).toBe(false);
    expect(
      isWorkspaceStatus({ ...status, trial_expires_at: "2026-12-31T23:30:00" }),
    ).toBe(false);
  });
  it.each(["return", "resubmit"])(
    "routes %s as a distinct owner intent",
    async (action) => {
      const call = vi.fn(async () => Response.json({}));
      const input = { ...command, label: null, action };
      await workspaceActivation(submit(input), tenant, call);
      expect(call).toHaveBeenCalledWith("workspace_setup", {
        ...input,
        target: tenant,
      });
    },
  );
  it("binds the business from the authenticated route and reuses the owner's original operation", async () => {
    const call = vi.fn(async () =>
      Response.json({
        phase: "verification",
        organisation_name: "Synthetic Optics",
        accounts: [],
        seats: [],
      }),
    );
    const response = await workspaceActivation(submit(command), tenant, call);
    expect(call).toHaveBeenCalledWith("workspace_setup", {
      ...command,
      target: tenant,
    });
    expect(isWorkspaceStatus(await response.json())).toBe(true);
    expect(response.headers.get("Cache-Control")).toContain("no-store");
  });
  it.each([
    { action: "approve" },
    { action: "consume" },
    { target: tenant },
    { account_id: "unknown" },
    { second_seat: tenant },
    { operation: null },
  ])("rejects invalid or privileged owner commands", async (extra) => {
    const call = vi.fn();
    expect(
      (
        await workspaceActivation(
          submit({ ...command, ...extra }),
          tenant,
          call,
        )
      ).status,
    ).toBe(422);
    expect(call).not.toHaveBeenCalled();
  });
  it("keeps database details out of an interrupted customer response", async () => {
    const response = await workspaceActivation(
      submit(command),
      tenant,
      async () =>
        Response.json({ message: "private table error" }, { status: 500 }),
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "setup_unavailable" });
  });
  it("rejects malformed status data and accepts retained drafts after a withdrawal", () => {
    const v = {
      phase: "withdrawn",
      organisation_name: null,
      accounts: [],
      seats: [],
    };
    expect(isWorkspaceStatus(v)).toBe(true);
    expect(isWorkspaceStatus({ ...v, phase: "approved_by_owner" })).toBe(false);
    expect(
      isWorkspaceStatus({ ...v, seats: [{ id: 1, label: "unknown" }] }),
    ).toBe(false);
  });
});
