import { dayClock, type BusyInterval } from "../features/booking/availability.ts";

type Subject = Readonly<{ tenantId: string; staffId: string }>;
export type Interval = Readonly<{ start: number; end: number }>;
export type OccupancyQuery = Subject & Interval & Readonly<{ evaluatedAt: number }>;
// Only a trusted adapter that verified the tenant, Staff and canonical linkage sets this reference.
type SourceInterval = Interval & { mirrorOfAppointmentId?: string };
type Mirror = Interval & { appointmentId: string };
type Category = "appointment" | "external_calendar";
type Health = "COMPLETE" | "NOT_CONFIGURED" | "STALE" | "UNAVAILABLE" | "INCOMPLETE";
type SourceData = { observedAt: number; coverage: Interval; intervals: readonly SourceInterval[] };
export type SourceSnapshot = OccupancyQuery & { category: Category; sourceKey: string } & (
  | ({ state: "COMPLETE" } & SourceData)
  | ({ state: "UNAVAILABLE" | "INCOMPLETE" | "STALE" } & Partial<SourceData>)
);

/** The adapter closes over a server-owned connection or canonical appointment reader. */
type Binding = Subject & {
  sourceKey: string;
  maxAgeMs: number;
  read(query: OccupancyQuery): Promise<SourceSnapshot>;
};
export type OccupancyRegistry = (subject: Subject) => Promise<Subject & {
  appointment: Binding | null;
  externalCalendars: readonly Binding[];
}>;

// Explicit configuration for environments with no enabled occupancy bindings. Replace this composition
// when either feature is enabled. A lookup failure must never select this default.
export const unconnectedSources: OccupancyRegistry = async subject => ({
  ...subject, appointment: null, externalCalendars: [],
});

export function occupancyQuery(subject: Subject, date: string, timezone: string, evaluatedAt: number,
  durationMinutes: number, beforeMinutes: number, afterMinutes: number): OccupancyQuery | null {
  const clock = dayClock(date, timezone);
  // Some IANA transitions skip/repeat midnight. Bound every unambiguous candidate minute.
  let first = clock(0), last = clock(1439);
  for (let minute = 1; first === null && minute < 1440; minute++) first = clock(minute);
  for (let minute = 1438; last === null && minute >= 0; minute--) last = clock(minute);
  if (first === null || last === null || last < first) return null;
  return { ...subject, start: first - beforeMinutes * 60_000,
    end: last + (durationMinutes + afterMinutes) * 60_000, evaluatedAt };
}

export function validInterval(value: Interval) {
  return value && Number.isSafeInteger(value.start) && Number.isSafeInteger(value.end) && value.start < value.end;
}

export function union(intervals: readonly Interval[]) {
  const merged: { start: number; end: number }[] = [];
  for (const interval of [...intervals].sort((a,b) => a.start - b.start || a.end - b.end)) {
    const last = merged.at(-1);
    if (last && interval.start <= last.end) last.end = Math.max(last.end, interval.end);
    else merged.push({ start: interval.start, end: interval.end });
  }
  return merged;
}

type Report = OccupancyQuery & { category: Category; sourceKey: string | null; state: Health; intervals: Interval[]; mirrors: Mirror[] };
type Occupancy = { available: boolean; occupied: BusyInterval[]; reports: Report[] };

async function readSource(query: OccupancyQuery, category: Category, binding: Binding): Promise<Report> {
  const report = { ...query, category, sourceKey: binding.sourceKey };
  const failure = (state: Health): Report => ({ ...report, state, intervals: [], mirrors: [] });
  try {
    const value = await binding.read(query);
    if (value.tenantId !== query.tenantId || value.staffId !== query.staffId || value.sourceKey !== binding.sourceKey ||
      value.category !== category || value.start !== query.start || value.end !== query.end ||
      value.evaluatedAt !== query.evaluatedAt) return failure("UNAVAILABLE");
    if (value.state === "STALE" || value.state === "UNAVAILABLE" || value.state === "INCOMPLETE") return failure(value.state);
    if (value.state !== "COMPLETE" || !Number.isSafeInteger(value.observedAt) || value.observedAt > query.evaluatedAt ||
      !validInterval(value.coverage) || !Array.isArray(value.intervals)) return failure("UNAVAILABLE");
    if (query.evaluatedAt - value.observedAt > binding.maxAgeMs) return failure("STALE");
    if (value.coverage.start > query.start || value.coverage.end < query.end) return failure("INCOMPLETE");
    for (const span of value.intervals) {
      if (!validInterval(span) || (span.mirrorOfAppointmentId !== undefined && (category !== "external_calendar" ||
        typeof span.mirrorOfAppointmentId !== "string" || !span.mirrorOfAppointmentId.length))) return failure("UNAVAILABLE");
    }
    const matching = value.intervals.filter(i => i.start < query.end && query.start < i.end);
    // The binary union counts each instant once. Keep verified mirrors separate for future move/edit checks.
    const links = new Map<string, Interval[]>();
    for (const span of matching) {
      if (!span.mirrorOfAppointmentId) continue;
      const spans = links.get(span.mirrorOfAppointmentId) ?? [];
      spans.push(span);
      links.set(span.mirrorOfAppointmentId, spans);
    }
    const mirrors = [...links.keys()].sort().flatMap(appointmentId =>
      union(links.get(appointmentId)!).map(i => ({ ...i, appointmentId })));
    return { ...report, state: "COMPLETE", intervals: union(matching), mirrors };
  } catch {
    return failure("UNAVAILABLE");
  }
}

/** Only call after the user's authorised, structurally eligible schedule projection. */
export async function readOccupancy(query: OccupancyQuery, registry: OccupancyRegistry): Promise<Occupancy> {
  const failedCategory = (category: Category): Report => ({
    ...query, category, sourceKey: null, state: "UNAVAILABLE", intervals: [], mirrors: [],
  });
  const unavailable: Occupancy = { available: false, occupied: [],
    reports: [failedCategory("appointment"), failedCategory("external_calendar")] };
  if (!validInterval(query) || !Number.isSafeInteger(query.evaluatedAt)) return unavailable;
  try {
    const plan = await registry({ tenantId: query.tenantId, staffId: query.staffId });
    if (plan.tenantId !== query.tenantId || plan.staffId !== query.staffId || !Array.isArray(plan.externalCalendars)) return unavailable;
    const groups: [Category, readonly Binding[]][] = [
      ["appointment", plan.appointment === null ? [] : [plan.appointment]], ["external_calendar", plan.externalCalendars],
    ];
    const reports: Report[] = [];
    for (const [category, bindings] of groups) {
      if (!bindings.length) reports.push({ ...query, category, sourceKey: null, state: "NOT_CONFIGURED", intervals: [], mirrors: [] });
      const keys = new Set<string>();
      for (const binding of bindings) {
        if (!binding || binding.tenantId !== query.tenantId || binding.staffId !== query.staffId ||
          typeof binding.sourceKey !== "string" || !binding.sourceKey || keys.has(binding.sourceKey) ||
          !Number.isSafeInteger(binding.maxAgeMs) || binding.maxAgeMs < 0 || typeof binding.read !== "function") return unavailable;
        keys.add(binding.sourceKey);
      }
      reports.push(...await Promise.all(bindings.map(binding => readSource(query, category, binding))));
    }
    const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    reports.sort((a,b) => compare(a.category,b.category) || compare(a.sourceKey ?? "",b.sourceKey ?? ""));
    const available = reports.every(r => r.state === "COMPLETE" || r.state === "NOT_CONFIGURED");
    const occupied = available ? union(reports.flatMap(r => r.intervals)).map(i => ({ ...i, staffId: query.staffId })) : [];
    return { available, occupied, reports };
  } catch {
    return unavailable;
  }
}

/** One source plan and snapshot per practitioner, including multi-date No Preference projections. */
export function practitionerOccupancy(registry: OccupancyRegistry, subject: Subject, dates: readonly string[]) {
  let signature: string | undefined;
  let pending: Promise<Occupancy> | null = null;
  return (zone: string, evaluatedAt: number, duration: number, before: number, after: number) => {
    const key = JSON.stringify([zone, evaluatedAt, duration, before, after]);
    if (signature === key) return pending;
    if (signature !== undefined) throw new Error("Inconsistent practitioner occupancy projection");
    signature = key;
    let start = Infinity, end = -Infinity;
    for (const date of dates) {
      const window = occupancyQuery(subject, date, zone, evaluatedAt, duration, before, after);
      if (!window) return null;
      start = Math.min(start, window.start);
      end = Math.max(end, window.end);
    }
    pending = readOccupancy({ ...subject, evaluatedAt, start, end }, registry);
    return pending;
  };
}
