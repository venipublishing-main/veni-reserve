import { describe, expect, it } from "vitest";
import {
  accessStatus,
  workspaceRoute,
  workspacePath,
  requiresWorkspaceReload,
  type WorkspaceTenant,
} from "../app/lib/workspace-context";
const id = "11111111-1111-4111-8111-111111111111";
const scoped = (caps: string[]): WorkspaceTenant => ({
  id,
  status: "ACTIVE",
  name: null,
  currency: null,
  locale: null,
  staffPlural: null,
  timezone: null,
  capabilities: ["tenant.read", ...caps],
});
describe("workspace deep links", () => {
  it.each([
    "/app/unknown",
    "/app/tenants/not-a-uuid/settings",
    workspacePath(id, "billing"),
    workspacePath(id, "settings/nested"),
  ])("rejects %s", (path) => expect(workspaceRoute(path)).toBeNull());
  it.each([
    "overview",
    "staff",
    "services",
    "locations",
    "settings",
    "customization",
  ])("resolves the exact tenant for %s", (page) =>
    expect(workspaceRoute(workspacePath(id, page))).toEqual({
      target: id,
      page,
    }),
  );
  it("requires the complete editor capability set", () => {
    expect(accessStatus(scoped(["staff.manage"]), "staff")).toBe(403);
    expect(accessStatus(scoped(["staff.manage", "staff.read"]), "staff")).toBe(
      200,
    );
  });
  it("keeps own-scope operations staged", () => {
    expect(
      accessStatus(scoped(["appointments.read_own"]), "appointments"),
    ).toBe(404);
    expect(accessStatus(scoped(["appointments.read_own"]), "settings")).toBe(
      403,
    );
  });
  it("maps supported legacy entry points", () =>
    expect(workspaceRoute("/app/customize")).toEqual({
      target: null,
      page: "customization",
    }));
});

describe("refreshing the authorized workspace", () => {
  const tenant = scoped(["staff.read"]);
  const initial = { selected: tenant, choices: [tenant] };
  it("keeps an editor when choices, names, timezone or terminology change", () => {
    const renamed = {
      ...tenant,
      name: "Renamed",
      timezone: "Europe/London",
      staffPlural: "Practitioners",
    };
    expect(
      requiresWorkspaceReload(initial, {
        selected: renamed,
        choices: [renamed, { ...tenant, id: crypto.randomUUID() }],
      }),
    ).toBe(false);
  });
  it("keeps the editor across permitted setup and active transitions", () => {
    expect(
      requiresWorkspaceReload(
        { selected: { ...tenant, status: "SETUP" }, choices: [tenant] },
        initial,
      ),
    ).toBe(false);
  });
  it("keeps authorized editors when a capability is added", () => {
    expect(
      requiresWorkspaceReload(initial, {
        ...initial,
        selected: scoped(["staff.read", "services.read"]),
      }),
    ).toBe(false);
  });
  it.each(["suspension", "capability loss", "selected business change"])(
    "retires editors on %s",
    (reason) => {
      const selected =
        reason === "suspension"
          ? { ...tenant, status: "SUSPENDED" as const }
          : reason === "capability loss"
            ? scoped([])
            : { ...tenant, id: crypto.randomUUID() };
      expect(
        requiresWorkspaceReload(initial, { selected, choices: [selected] }),
      ).toBe(true);
    },
  );
});
