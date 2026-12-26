import { projectOrder, type Order } from "./agenda-order";
import { validColour } from "../features/booking/colour-token";
import { tenantIdPattern } from "./workspace-context";

export const agendaSections = ["agenda", "upcoming", "attention"] as const;
export type AgendaSection = (typeof agendaSections)[number];
export const states = {
  SCHEDULED: "Scheduled",
  CHECKED_IN: "Checked in",
  IN_PROGRESS: "In progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  NO_SHOW: "No-show",
};
export const confirmations = {
  NOT_REQUIRED: "Not required",
  PENDING: "Pending",
  CONFIRMED: "Confirmed",
  DECLINED: "Declined",
};
export type Appointment = {
  id: string;
  revision: number;
  start: number;
  end: number;
  service: string;
  location: string;
  locationId: string;
  staff: string;
  staffColour?: string;
  status: keyof typeof states;
  confirmation: keyof typeof confirmations;
  potentialNoShow?: true;
  customer?: string;
};
export type Agenda = {
  day: string;
  timezone: string;
  first: number;
  until: number;
  items: Appointment[];
  more: boolean;
  order?: Order;
  boundary?: string;
};

function dateValid(day: string) {
  if (
    !/^\d{4}-\d\d-\d\d$/.test(day) ||
    day < "1900-01-01" ||
    day > "2100-12-31"
  )
    return false;
  const ms = Date.parse(day + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(day);
}
export function agendaQuery(q: URLSearchParams) {
  const allowed = ["day", "location", "section", "after", "id"];
  if (
    [...q.keys()].some((k) => !allowed.includes(k) || q.getAll(k).length !== 1)
  )
    return null;
  const day = q.get("day"),
    location = q.get("location"),
    section = q.get("section") ?? "agenda";
  const after = q.get("after"),
    id = q.get("id");
  if (
    (day !== null && !dateValid(day)) ||
    (location !== null && !tenantIdPattern.test(location)) ||
    !agendaSections.some((s) => s === section) ||
    (after === null) !== (id === null) ||
    (id !== null && (!day || !tenantIdPattern.test(id))) ||
    (after !== null &&
      (!/^-?\d{1,15}$/.test(after) || !Number.isSafeInteger(Number(after))))
  )
    return null;
  return {
    local_day: day,
    location,
    section,
    after_start: after === null ? null : Number(after),
    after_id: id,
  };
}

export function projectAgenda(value: unknown): Agenda {
  if (!value || typeof value !== "object") throw Error("Missing agenda");
  const { day, timezone, first, until, more, items } = value as Agenda;
  if (
    !dateValid(day) ||
    typeof timezone !== "string" ||
    !timezone ||
    typeof more !== "boolean" ||
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(until) ||
    until < first ||
    !Array.isArray(items) ||
    items.length > 25
  )
    throw Error("Invalid agenda");
  new Intl.DateTimeFormat("en", { timeZone: timezone });
  return {
    day,
    timezone,
    first,
    until,
    more,
    ...projectOrder(value as Agenda),
    items: items.map((row) => {
      const {
        id,
        revision,
        start,
        end,
        service,
        location,
        locationId,
        staff,
        status,
        confirmation,
        customer,
      } = row;
      if (
        !tenantIdPattern.test(id) ||
        !tenantIdPattern.test(locationId) ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end <= start ||
        end <= first ||
        start >= until ||
        !Object.hasOwn(states, status) ||
        !Object.hasOwn(confirmations, confirmation) ||
        ![service, location, staff].every(
          (s) => typeof s === "string" && s.length > 0 && s.length <= 160,
        ) ||
        (customer !== undefined &&
          (typeof customer !== "string" || customer.length > 80))
      )
        throw Error("Invalid appointment");
      return {
        id,
        revision,
        start,
        end,
        service,
        location,
        locationId,
        staff,
        status,
        confirmation,
        ...(validColour(row.staffColour) ? { staffColour: row.staffColour } : {}),
        ...(row.potentialNoShow === true && status === "SCHEDULED"
          ? { potentialNoShow: true as const }
          : {}),
        ...(customer === undefined ? {} : { customer }),
      };
    }),
  };
}
