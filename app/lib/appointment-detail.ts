import { initialOrder, parameters, returnOrder } from "./agenda-order";
import { agendaSections, states, confirmations } from "./today-agenda";
import { tenantIdPattern, workspacePath } from "./workspace-context";

export const sources = {
  PUBLIC_BOOKING: "Public booking",
  ADMIN: "Business operator",
  IMPORT: "Import",
  MIGRATION: "Migration",
  API_INTEGRATION: "Integration",
  RECURRING_SERIES: "Recurring series",
};
export const actions = {
  created: "Created",
  status: "Lifecycle changed",
  confirmation: "Confirmation changed",
  rescheduled: "Rescheduled",
  reassigned: "Practitioner changed",
  service: "Service changed",
  location: "Location changed",
  rules: "Booking terms changed",
  cancelled: "Cancelled",
  correction: "Corrected",
};
type Status = keyof typeof states;
type Confirmation = keyof typeof confirmations;
type HistoryEvent = {
  revision: number;
  time: string;
  actions: (keyof typeof actions)[];
  status?: Status;
  confirmation?: Confirmation;
};
export type Detail = {
  reference: string;
  revision: number;
  timezone: string;
  service: string;
  practitioner: string;
  location: string;
  start: number;
  end: number;
  duration: number;
  before: number;
  after: number;
  status: Status;
  confirmation: Confirmation;
  source: keyof typeof sources;
  noShowEligible?: boolean;
  noShowGrace?: number;
  participant?: string;
  history?: HistoryEvent[];
  more?: boolean;
};
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Invalid detail");
  return value as Record<string, unknown>;
}
function label(v: unknown, max: number) {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    throw Error("Invalid label");
  return v;
}
function integer(v: unknown, min: number, max = Number.MAX_SAFE_INTEGER) {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max)
    throw Error("Invalid number");
  return v;
}
function code<T extends object>(choices: T, v: unknown) {
  if (typeof v !== "string" || !Object.hasOwn(choices, v))
    throw Error("Invalid code");
  return v as keyof T;
}
export function projectDetail(value: unknown): Detail {
  const r = record(value),
    reference = label(r.reference, 32),
    timezone = label(r.timezone, 100);
  if (!/^[A-Z0-9][A-Z0-9-]{3,31}$/.test(reference))
    throw Error("Invalid reference");
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  const d: Detail = {
    reference,
    timezone,
    revision: integer(r.revision, 1),
    service: label(r.service, 160),
    practitioner: label(r.practitioner, 160),
    location: label(r.location, 160),
    start: integer(r.start, -62135596800000),
    end: integer(r.end, -62135596800000),
    duration: integer(r.duration, 1, 10080),
    before: integer(r.before, 0, 1440),
    after: integer(r.after, 0, 1440),
    status: code(states, r.status),
    confirmation: code(confirmations, r.confirmation),
    source: code(sources, r.source),
  };
  if (d.end - d.start !== d.duration * 60000)
    throw Error("Invalid service interval");
  if (r.noShowEligible !== undefined || r.noShowGrace !== undefined) {
    if (d.status !== "SCHEDULED" || typeof r.noShowEligible !== "boolean")
      throw Error("Invalid no-show eligibility");
    d.noShowGrace = integer(r.noShowGrace, 0, 1440);
    d.noShowEligible = r.noShowEligible;
  }
  if (r.participant !== undefined) d.participant = label(r.participant, 80);
  if (r.history !== undefined || r.more !== undefined) {
    if (
      !Array.isArray(r.history) ||
      r.history.length > 10 ||
      typeof r.more !== "boolean" ||
      (r.more && r.history.length !== 10)
    )
      throw Error("Invalid history");
    let previous = 0;
    d.history = r.history.map((v) => {
      const h = record(v),
        revision = integer(h.revision, previous + 1, d.revision),
        time = label(h.time, 48);
      if (
        !Number.isFinite(Date.parse(time)) ||
        !Array.isArray(h.actions) ||
        !h.actions.length ||
        h.actions.length > 10
      )
        throw Error("Invalid event");
      previous = revision;
      return {
        revision,
        time,
        actions: h.actions.map((a) => code(actions, a)),
        ...(h.status === undefined ? {} : { status: code(states, h.status) }),
        ...(h.confirmation === undefined
          ? {}
          : { confirmation: code(confirmations, h.confirmation) }),
      };
    });
    d.more = r.more;
  }
  return d;
}
export function historyQuery(q: URLSearchParams) {
  if (
    [...q.keys()].some(
      (k) => !["after", "revision"].includes(k) || q.getAll(k).length !== 1,
    )
  )
    return null;
  if (!q.size) return { after_revision: null, expected_revision: null };
  const after = q.get("after") ?? "",
    revision = q.get("revision") ?? "";
  if (
    ![after, revision].every(
      (s) => /^[1-9]\d{0,9}$/.test(s) && Number(s) <= 2147483647,
    ) ||
    Number(after) > Number(revision)
  )
    return null;
  return { after_revision: Number(after), expected_revision: Number(revision) };
}
export function detailPath(tenant: string, id: string, from: string) {
  return workspacePath(tenant, "appointments") + "/" + id + "?" + from;
}
export function todayReturn(q: URLSearchParams) {
  const order = returnOrder(q);
  const section = agendaSections.find(s=>s===q.get("section"));
  const location = validFilter(q.get("location"));
  return new URLSearchParams({
    ...(order!==initialOrder ? parameters(order) : {}),
    ...(section && section!=="agenda" ? {section} : {}),
    ...(location ? {location} : {}),
  }).toString();
}
export function calendarReturn(q: URLSearchParams) {
  const v = q.get("view"),
    d = q.get("day");
  const view = v === "Week" || v === "Agenda" ? v : "Day";
  const valid =
    !!d &&
    /^\d{4}-\d\d-\d\d$/.test(d) &&
    d >= "1900-01-01" &&
    d <= "2100-12-31" &&
    Number.isFinite(Date.parse(d)) &&
    new Date(d).toISOString().slice(0, 10) === d;
  const order = returnOrder(q);
  return {view, day: valid ? d : "", ...(view==="Agenda" && order!==initialOrder ? parameters(order) : {})} as const;
}
export function validFilter(v: unknown) {
  return typeof v === "string" && tenantIdPattern.test(v) ? v : null;
}
