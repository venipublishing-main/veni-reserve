export type TenantChoice = {
  id: string;
  name: string | null;
  status: "SETUP" | "ACTIVE" | "SUSPENDED" | "ARCHIVED";
};
export type WorkspaceTenant = TenantChoice & {
  timezone: string | null;
  locale: string | null;
  currency: string | null;
  staffPlural: string | null;
  capabilities: string[];
};
export type WorkspaceContext = {
  choices: TenantChoice[];
  selected: WorkspaceTenant | null;
};
export const tenantIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
type Destination = {
  id: string;
  label: string;
  group: string;
  all?: string[];
  any?: string[];
  staged?: boolean;
};
export const destinations: Destination[] = [
  {id:"requests",label:"Booking requests",group:"Operate",any:["requests.list","requests.read"]},
  { id:"booking",label:"New appointment",group:"Operate",any:["appointments.create","customers.create"] },
  {
    id: "today",
    label: "Today",
    group: "Operate",
    any: ["appointments.read_all", "appointments.read_own"],
  },
  {
    id: "calendar",
    label: "Calendar",
    group: "Operate",
    any: ["calendar.read_all", "calendar.read_own"],
  },
  {
    id: "appointments",
    label: "Appointments",
    group: "Operate",
    any: ["appointments.read_all", "appointments.read_own"],
    staged: true,
  },
  {
    id: "clients",
    label: "Customers",
    group: "Operate",
    all: ["customers.read_all"],
  },
  {
    id: "staff",
    label: "Staff",
    group: "Configure delivery",
    all: ["staff.read", "staff.manage"],
  },
  {
    id: "services",
    label: "Services",
    group: "Configure delivery",
    all: ["services.read", "services.manage"],
  },
  {
    id: "locations",
    label: "Locations",
    group: "Configure delivery",
    all: ["tenant.settings_manage"],
  },
  {
    id: "availability",
    label: "Availability",
    group: "Configure delivery",
    any: ["availability.read_all", "availability.read_own"],
    staged: true,
  },
  {
    id: "resources",
    label: "Resources",
    group: "Configure delivery",
    all: ["resources.manage"],
    staged: true,
  },
  {
    id: "communications",
    label: "Communications",
    group: "Engage / present",
    all: ["communications.read"],
    staged: true,
  },
  {
    id: "customization",
    label: "Customization",
    group: "Engage / present",
    all: ["themes.read", "themes.edit"],
  },
  {
    id: "reports",
    label: "Reports",
    group: "Engage / present",
    all: ["reports.view"],
    staged: true,
  },
  {
    id: "integrations",
    label: "Integrations",
    group: "Connect / administer",
    all: ["integrations.read"],
    staged: true,
  },
  {
    id: "settings",
    label: "Settings",
    group: "Connect / administer",
    all: ["tenant.settings_manage"],
  },
];
export function permitted(t: WorkspaceTenant, d: Destination) {
  return (
    (!["clients","booking","requests"].includes(d.id) || t.status==="ACTIVE") && t.capabilities.includes("tenant.read") &&
    (d.all ?? []).every((c) => t.capabilities.includes(c)) &&
    (!d.any || d.any.some((c) => t.capabilities.includes(c)))
  );
}
export function workspaceRoute(path: string) {
  if (
    [
      "/app",
      "/app/",
      "/app/onboarding",
      "/app/settings",
      "/app/customize",
    ].includes(path)
  )
    return {
      target: null,
      page:
        path === "/app/settings"
          ? "settings"
          : path === "/app/customize"
            ? "customization"
            : "overview",
    };
  const appointment =
    /^\/app\/tenants\/([^/]+)\/appointments\/([^/]+)\/?$/.exec(path);
  if (
    appointment &&
    tenantIdPattern.test(appointment[1]) &&
    tenantIdPattern.test(appointment[2])
  )
    return {
      target: appointment[1],
      page: "detail",
      appointment: appointment[2],
    };
  const match = /^\/app\/tenants\/([^/]+)(?:\/([a-z]+))?\/?$/.exec(path);
  if (!match || !tenantIdPattern.test(match[1])) return null;
  const page = match[2] ?? "overview";
  return page === "overview" || destinations.some((d) => d.id === page)
    ? { target: match[1], page }
    : null;
}
export function workspacePath(id: string, page = "overview") {
  return "/app/tenants/" + id + "/" + page;
}
export function tenantName(t: TenantChoice) {
  return t.name ?? "Business " + t.id.slice(0, 8);
}
export function accessStatus(t: WorkspaceTenant, page: string) {
  if (page === "overview") return 200;
  if (page === "detail")
    return t.status === "ACTIVE" &&
      t.capabilities.includes("tenant.read") &&
      t.capabilities.some(
        (c) => c === "appointments.read_all" || c === "appointments.read_own",
      )
      ? 200
      : 403;
  const d = destinations.find((d) => d.id === page);
  if (!d) return 404;
  if (!permitted(t, d)) return 403;
  return d.staged ? 404 : 200;
}

/** Only a different active business or a loss of authority retires its editors.
 * Display fields and newly granted choices can be replaced in place. */
export function requiresWorkspaceReload(
  previous: WorkspaceContext,
  next: WorkspaceContext,
) {
  const before = previous.selected,
    after = next.selected;
  if (before?.id !== after?.id) return true;
  if (!before || !after) return false;
  return (
    before.capabilities.some((code) => !after.capabilities.includes(code)) ||
    (["SETUP", "ACTIVE"].includes(before.status) &&
      !["SETUP", "ACTIVE"].includes(after.status))
  );
}
