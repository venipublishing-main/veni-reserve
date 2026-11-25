import {
  agendaQuery,
  projectAgenda,
  type Agenda,
  type Appointment,
} from "./today-agenda";
import { tenantIdPattern } from "./workspace-context";

export type CalendarPage = Omit<Agenda, "items"> & {
  items: (Appointment & { staffId: string })[];
  boundaries: number[];
  scope: string;
};
export function calendarQuery(q: URLSearchParams) {
  const shared = new URLSearchParams(q);
  const span = q.get("span") ?? "1",
    practitioner = q.get("practitioner"),
    scope = q.get("scope");
  if (
    q.has("section") ||
    !["1", "7"].includes(span) ||
    (practitioner !== null && !tenantIdPattern.test(practitioner)) ||
    (scope !== null && !/^[0-9a-f]{32}$/.test(scope)) ||
    q.has("id") !== q.has("scope")
  )
    return null;
  for (const k of ["span", "practitioner", "scope"]) {
    if (q.getAll(k).length > 1) return null;
    shared.delete(k);
  }
  const common = agendaQuery(shared);
  if (!common) return null;
  return {
    local_day: common.local_day,
    location: common.location,
    after_id: common.after_id,
    after_start: common.after_start,
    span: Number(span),
    practitioner,
    expected_scope: scope,
  };
}
export function projectCalendar(value: unknown, span: number): CalendarPage {
  const agenda = projectAgenda(value);
  const raw = value as CalendarPage;
  if (
    !Array.isArray(raw.boundaries) ||
    raw.boundaries.length !== span + 1 ||
    raw.boundaries[0] !== agenda.first ||
    raw.boundaries.at(-1) !== agenda.until ||
    !raw.boundaries.every(
      (n, i, a) =>
        Number.isSafeInteger(n) &&
        (i === 0 || (n >= a[i - 1] && n - a[i - 1] <= 172800000)),
    ) ||
    typeof raw.scope !== "string" ||
    !/^[0-9a-f]{32}$/.test(raw.scope)
  )
    throw Error("Invalid calendar range");
  return {
    ...agenda,
    boundaries: raw.boundaries,
    scope: raw.scope,
    items: agenda.items.map((row, i) => {
      const id = raw.items[i].staffId;
      if (typeof id !== "string" || !tenantIdPattern.test(id))
        throw Error("Invalid practitioner");
      return { ...row, staffId: id };
    }),
  };
}
export function shiftDay(day: string, offset: number) {
  const d = new Date(day + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}
