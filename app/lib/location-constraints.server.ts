import { dayClock, type AvailabilityDecision, type WorkingPeriod } from "../features/booking/availability.ts";
import { union, validInterval, type Interval } from "./occupancy.server.ts";

type Scope = Readonly<{ tenantId: string; serviceId: string; locationId: string }>;
export type ConstraintQuery = Scope & Interval & { timezone: string; evaluatedAt: number };
type Kind = "location_hours" | "location_capacity" | "resource_capacity";
type Identity = Scope & { kind: Kind; resourceId: string | null; sourceKey: string };
type SourceQuery = Identity & ConstraintQuery;
type Week = readonly (readonly WorkingPeriod[])[];
type Failure = "STALE" | "UNAVAILABLE" | "INCOMPLETE";
type Snapshot = SourceQuery & (
  | { state: Failure }
  | { state: "COMPLETE"; coverage: Interval; observedAt: number; data: Week | readonly Interval[] }
);
export type ConstraintSource = Identity & {
  maxAgeMs: number;
  read?: (query: SourceQuery) => Promise<Snapshot>;
};
type Requirement = { fixed: string } | { assignments: Readonly<Record<string,string>> };
type Plan = { hours: ConstraintSource | null; capacity: ConstraintSource | null;
  requirements: readonly Requirement[]; resources: Readonly<Record<string,ConstraintSource>> };
export type ConstraintRegistry = (query: ConstraintQuery) => Promise<ConstraintQuery & (
  | { state: Failure } | ({ state: "COMPLETE" } & Plan)
)>;

// The current canonical release has no enabled Location-hours, capacity or Resource bindings.
export const unconnectedConstraints: ConstraintRegistry = async query => ({
  ...query, state: "COMPLETE", hours: null, capacity: null, requirements: [], resources: {},
});

type Intervals = { state: "COMPLETE"; intervals: Interval[] } | { state: Failure | "NOT_CONFIGURED" };
type Reason = "outside_location_hours" | "location_hours_unavailable" | "location_capacity_busy" |
  "location_capacity_unavailable" | "resource_busy" | "resource_unavailable" | "constraints_unavailable";
export type ConstraintCheck = (staffId: string, start: number, end: number) => Reason | null;
const unknown: ConstraintCheck = () => "constraints_unavailable";
const disabled = { state: "NOT_CONFIGURED" } as const;
const unavailable = { state: "UNAVAILABLE" } as const;
const minuteMs = 60_000;
const dayMs = 1440 * minuteMs;
const isId = (v: unknown): v is string => typeof v === "string" &&
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v);

function sameScope(a: Scope, b: Scope) {
  return a.tenantId === b.tenantId && a.serviceId === b.serviceId && a.locationId === b.locationId;
}
function sameQuery(a: ConstraintQuery, b: ConstraintQuery) {
  return sameScope(a,b) && a.start === b.start && a.end === b.end && a.timezone === b.timezone && a.evaluatedAt === b.evaluatedAt;
}

// Week is Sunday-first in the effective Location timezone. Only uniquely resolvable wall minutes grant coverage.
function openingHours(q: ConstraintQuery, data: Week): Interval[] {
  // dayClock also returns an empty clock for unknown zones; distinguish that fault from a closed week.
  new Intl.DateTimeFormat("en", {timeZone:q.timezone});
  if (!Array.isArray(data) || data.length !== 7) throw Error("Invalid opening week");
  for (const day of data) {
    if (!Array.isArray(day)) throw Error("Invalid opening day");
    for (const p of day) {
      if (!Number.isInteger(p.opens) || !Number.isInteger(p.closes) || p.opens < 0 ||
        p.opens >= p.closes || p.closes > 1440) throw Error("Invalid opening period");
    }
  }
  const periods: Interval[] = [];
  // Iterate civil-date labels using UTC arithmetic. Padding includes all IANA offsets.
  const from = Math.floor(q.start/dayMs)-1, until = Math.floor((q.end-1)/dayMs)+1;
  for (let n=from; n<=until; n++) {
    const label = new Date(n*dayMs);
    const clock = dayClock(label.toISOString().slice(0,10),q.timezone);
    for (const p of data[label.getUTCDay()]) {
      const first=clock(p.opens), last=clock(p.closes);
      if (first !== null && last !== null && last-first === (p.closes-p.opens)*minuteMs) {
        if (first<q.end && q.start<last) periods.push({start:first,end:last});
        continue;
      }
      for (let m=p.opens; m<p.closes; m++) {
        const start=clock(m), end=clock(m+1);
        if (start !== null && end !== null && end-start === minuteMs && start < q.end && q.start < end)
          periods.push({start,end});
      }
    }
  }
  return union(periods);
}

async function readBinding(q: ConstraintQuery, kind: Kind, resourceId: string | null, source?: ConstraintSource | null): Promise<Intervals> {
  try {
    if (!source || !sameScope(source,q) || source.kind !== kind || source.resourceId !== resourceId ||
      typeof source.sourceKey !== "string" || !source.sourceKey || !Number.isSafeInteger(source.maxAgeMs) ||
      source.maxAgeMs < 0 || typeof source.read !== "function") return unavailable;
    const query = { ...q, kind, resourceId, sourceKey: source.sourceKey };
    const row = await source.read(query);
    if (!sameQuery(row,q) || row.kind !== kind || row.resourceId !== resourceId || row.sourceKey !== source.sourceKey) return unavailable;
    if (row.state === "STALE" || row.state === "UNAVAILABLE" || row.state === "INCOMPLETE") return { state: row.state };
    if (row.state !== "COMPLETE" || !Number.isSafeInteger(row.observedAt) || row.observedAt > q.evaluatedAt ||
      !validInterval(row.coverage)) return unavailable;
    if (q.evaluatedAt-row.observedAt > source.maxAgeMs) return {state:"STALE"};
    if (row.coverage.start > q.start || row.coverage.end < q.end) return {state:"INCOMPLETE"};
    if (kind === "location_hours") return { state:"COMPLETE", intervals:openingHours(q,row.data as Week) };
    if (!Array.isArray(row.data)) return unavailable;
    const intervals = row.data as readonly Interval[];
    for (const span of intervals) if (!validInterval(span)) return unavailable;
    return { state:"COMPLETE", intervals:union(intervals.filter(i=>i.start<q.end && q.start<i.end)) };
  } catch {
    return unavailable;
  }
}

function assignedResources(requirements: readonly Requirement[], staffId: string): string[] | null {
  const ids = new Set<string>();
  for (const req of requirements) {
    if (!req || typeof req !== "object" || ("fixed" in req) === ("assignments" in req)) return null;
    let id;
    if ("fixed" in req) id = req.fixed;
    else if (req.assignments && Object.hasOwn(req.assignments,staffId)) id = req.assignments[staffId];
    if (!isId(id)) return null;
    ids.add(id);
  }
  return [...ids].sort();
}

/** Resolve one immutable plan for the verified Service, Location and eligible roster. */
export async function resolveConstraints(q: ConstraintQuery, roster: readonly string[], registry: ConstraintRegistry): Promise<ConstraintCheck> {
  if (!validInterval(q) || !Number.isSafeInteger(q.evaluatedAt)) return unknown;
  try {
    const plan = await registry(q);
    if (!sameQuery(plan,q) || plan.state !== "COMPLETE" || !Array.isArray(plan.requirements) ||
      !plan.resources || typeof plan.resources !== "object" || Array.isArray(plan.resources)) return unknown;
    const assignments = new Map(roster.map(staff => [staff,assignedResources(plan.requirements,staff)]));
    const ids = new Set([...assignments.values()].flatMap(required => required ?? []));
    const [hours, capacity, resources] = await Promise.all([
      plan.hours === null ? disabled : readBinding(q,"location_hours",null,plan.hours),
      plan.capacity === null ? disabled : readBinding(q,"location_capacity",null,plan.capacity),
      Promise.all([...ids].map(async id => [id, await readBinding(q,"resource_capacity",id,
        Object.hasOwn(plan.resources,id) ? plan.resources[id] : undefined)] as const)),
    ]);
    const busyByResource = new Map(resources);
    return (staff,start,end) => {
      if (!assignments.has(staff) || !validInterval({start,end}) || start < q.start || end > q.end) return "constraints_unavailable";
      if (hours.state === "COMPLETE") {
        if (!hours.intervals.some(i=>i.start<=start && end<=i.end)) return "outside_location_hours";
      } else if (hours.state !== "NOT_CONFIGURED") return "location_hours_unavailable";
      const overlaps = (i: Interval) => start < i.end && i.start < end;
      if (capacity.state === "COMPLETE") {
        if (capacity.intervals.some(overlaps)) return "location_capacity_busy";
      } else if (capacity.state !== "NOT_CONFIGURED") return "location_capacity_unavailable";
      const required = assignments.get(staff);
      if (!required) return "resource_unavailable";
      let busy = false;
      for (const id of required) {
        const result = busyByResource.get(id);
        if (result?.state !== "COMPLETE") return "resource_unavailable";
        if (result.intervals.some(overlaps)) busy = true;
      }
      return busy ? "resource_busy" : null;
    };
  } catch {
    return unknown;
  }
}

export function checkConstraints(decision: AvailabilityDecision, staffId: string, check: ConstraintCheck): AvailabilityDecision {
  if (!decision.ok) return decision;
  const reason = check(staffId,decision.occupiedStart,decision.occupiedEnd);
  return reason ? { ok:false, reason } : decision;
}
