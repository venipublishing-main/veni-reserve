import { checkConstraints, resolveConstraints, unconnectedConstraints, type ConstraintCheck, type ConstraintRegistry } from "./location-constraints.server.ts";
import { practitionerOccupancy, unconnectedSources, type OccupancyRegistry } from "./occupancy.server.ts";
import { dayClock, type AvailabilityDecision, type AvailabilityRejection } from "../features/booking/availability.ts";
import { evaluateServiceDay, readProjection, record, uuid, type ServiceDayContext } from "./practitioner-schedule.server.ts";

export type NoPreferenceQuery = { target: string; service: string; location: string; on_date: string };
type StaffDate = { staffId: string; date: string; timezone: string };
type Ranked = { staffId: string; sortOrder: number };
type EligibleDay = Extract<Awaited<ReturnType<typeof evaluateServiceDay>>, { eligible: true }>;
type Candidate = Ranked & { clock: Map<number, LocalMinute>; days: Map<string, EligibleDay> };
type LocalMinute = { date: string; minute: number };
type Slot = { start: number; staffId: string };
type Diagnostic = { staffId: string; decision: AvailabilityDecision };
type Rejection = AvailabilityRejection | "no_eligible_practitioners" | "no_working_availability" | "candidates_unavailable";
type Decision = ({ ok: true } & Slot | { ok: false; reason: Rejection }) & { candidates: Diagnostic[] };
const minuteMs = 60_000;

function invalid(): never {
  throw new Error("Invalid No Preference day projection");
}

// PostgreSQL UUID order equals lexical order for canonical lower-case UUID strings.
function assignmentOrder(a: Ranked, b: Ranked) {
  if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
  if (a.staffId === b.staffId) return 0;
  return a.staffId < b.staffId ? -1 : 1;
}

/** Both listing and explanation pass the available candidates for this one instant
 * in assignment order. A future per-slot policy can select from the same set. */
function provisionalSlot(start: number, available: readonly Ranked[]): Slot {
  return { start, staffId: available[0].staffId };
}

function localClock(first: number, end: number, timezone: string) {
  const format = new Intl.DateTimeFormat("en-CA", { timeZone: timezone, year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
  const clock = new Map<number, LocalMinute>();
  for (let start = first; start < end; start += minuteMs) {
    const parts = Object.fromEntries(format.formatToParts(start).map(part => [part.type, part.value]));
    if (parts.second !== "00") invalid();
    clock.set(start, { date: parts.year.padStart(4, "0") + "-" + parts.month + "-" + parts.day,
      minute: Number(parts.hour) * 60 + Number(parts.minute) });
  }
  return clock;
}

/** Discover the roster with the caller's token before resolving staff-scoped occupancy. */
export async function readNoPreferenceDay(read: (query: NoPreferenceQuery) => Promise<Response>,
  query: NoPreferenceQuery, contextFor: (key: StaffDate) => ServiceDayContext, registry: OccupancyRegistry = unconnectedSources,
  constraints: ConstraintRegistry = unconnectedConstraints) {
  const source = await readProjection(read, query);
  if (![query.target, query.service, query.location].every(uuid) || source.tenant_id !== query.target ||
    source.service_id !== query.service || source.location_id !== query.location || source.date !== query.on_date ||
    typeof source.timezone !== "string" || !source.timezone || !Array.isArray(source.candidates) ||
    source.candidate_count !== source.candidates.length) invalid();
  const boundary = dayClock(query.on_date, source.timezone);
  const first = source.start, end = source.end;
  if (typeof first !== "number" || typeof end !== "number" || first !== boundary(0) || end !== boundary(1440) ||
    end <= first || first % minuteMs !== 0 || end % minuteMs !== 0) invalid();

  const clocks = new Map<string, ReturnType<typeof localClock>>();
  const clockFor = (zone: string) => {
    let clock = clocks.get(zone);
    if (!clock) {
      clock = localClock(first, end, zone);
      clocks.set(zone, clock);
    }
    return clock;
  };
  const locationClock = clockFor(source.timezone);
  const instants = [...locationClock.keys()].filter(start => locationClock.get(start)?.date === query.on_date);
  const onDate = new Set(instants);
  const roster = new Set<string>();
  let hasWorkingHours = false;
  let bookingPolicy: string | undefined;
  let evaluatedAt: number | undefined, before = 0, tail = 0;

  const candidates: Candidate[] = [];
  for (const row of source.candidates) {
    if (!record(row) || !uuid(row.staff_id) || row.staff_id !== row.staff_id.toLowerCase() ||
      roster.has(row.staff_id) || typeof row.sort_order !== "number" || !Number.isInteger(row.sort_order) ||
      row.sort_order < 0 || row.sort_order > 9999 || typeof row.timezone !== "string" || !row.timezone ||
      !Array.isArray(row.days)) invalid();
    const { staff_id: staffId, timezone } = row;
    roster.add(staffId);
    const clock = clockFor(timezone);
    const dates = new Set(instants.map(start => clock.get(start)!.date));
    const days = new Map<string, EligibleDay>();
    const load = practitionerOccupancy(registry, { tenantId: query.target, staffId }, [...dates]);
    let signature: string | undefined;
    for (const day of row.days) {
      if (!record(day) || typeof day.date !== "string" || !dates.delete(day.date) || day.timezone !== timezone) invalid();
      const key = { ...query, on_date: day.date, practitioner: staffId, mode: "NO_PREFERENCE" as const };
      const evaluation = await evaluateServiceDay(day, key, contextFor({ staffId, date: day.date, timezone }), load);
      const periods = day.periods;
      if (!evaluation.eligible || !Array.isArray(periods)) invalid();
      const policy = JSON.stringify(evaluation.bookingWindow);
      if ((evaluation.bookingWindow && evaluation.bookingWindow.timezone !== source.timezone) ||
        (bookingPolicy !== undefined && policy !== bookingPolicy)) invalid();
      bookingPolicy = policy;
      evaluatedAt = evaluation.bookingWindow?.evaluatedAt;
      before = Math.max(before,evaluation.serviceRules.bufferBeforeMinutes);
      tail = Math.max(tail,evaluation.serviceRules.durationMinutes + evaluation.serviceRules.bufferAfterMinutes);
      const version = JSON.stringify([day.revision, evaluation.serviceRules]);
      if (signature !== undefined && signature !== version) invalid();
      signature = version;
      // M3.2 saved periods are ordered, separated, and absent at revision zero.
      let previousClose = -1;
      for (const period of periods) {
        if (day.revision === 0 || period.opens <= previousClose) invalid();
        previousClose = period.closes;
      }
      if (!hasWorkingHours) hasWorkingHours = instants.some(start => {
        const local = clock.get(start)!;
        return local.date === day.date && evaluation.worksAt(local.minute);
      });
      days.set(day.date, evaluation);
    }
    if (dates.size !== 0) invalid();
    candidates.push({ staffId, sortOrder: row.sort_order, clock, days });
  }
  candidates.sort(assignmentOrder);
  const limits: ConstraintCheck = evaluatedAt === undefined ? () => "constraints_unavailable" : await resolveConstraints({
    tenantId:query.target,serviceId:query.service,locationId:query.location,timezone:source.timezone,evaluatedAt,
    start:first-before*minuteMs,end:end+(tail-1)*minuteMs,
  },[...roster],constraints);

  function list(): Slot[] {
    const available = new Map<number, Ranked[]>();
    for (const candidate of candidates) {
      for (const [date, day] of candidate.days) {
        for (const minute of day.list()) {
          const decision = checkConstraints(day.check(minute),candidate.staffId,limits);
          if (!decision.ok || !onDate.has(decision.start)) continue;
          const local = candidate.clock.get(decision.start);
          if (local?.date !== date || local.minute !== minute) invalid();
          const choices = available.get(decision.start);
          if (choices) choices.push(candidate);
          else available.set(decision.start, [candidate]);
        }
      }
    }
    return [...available.entries()].sort(([a], [b]) => a - b).map(([start, choices]) => provisionalSlot(start, choices));
  }

  function check(start: number): Decision {
    if (!onDate.has(start)) return { ok: false, reason: "invalid_local_time", candidates: [] };
    if (!candidates.length) return { ok: false, reason: "no_eligible_practitioners", candidates: [] };
    const diagnostics = candidates.map(candidate => {
      const { date, minute } = candidate.clock.get(start)!;
      const decision = checkConstraints(candidate.days.get(date)!.check(minute),candidate.staffId,limits);
      if (decision.ok && decision.start !== start) invalid();
      return { staffId: candidate.staffId, decision };
    });
    const available = candidates.filter((_, index) => diagnostics[index].decision.ok);
    if (available.length) return { ok: true, ...provisionalSlot(start, available), candidates: diagnostics };
    const reasons = new Set(diagnostics.flatMap(d => d.decision.ok ? [] : [d.decision.reason]));
    let reason: Rejection = reasons.size === 1 ? [...reasons][0] : "candidates_unavailable";
    if (reasons.has("occupancy_unavailable")) reason = "occupancy_unavailable";
    if (!hasWorkingHours && reason === "outside_staff_hours") reason = "no_working_availability";
    return { ok: false, reason, candidates: diagnostics };
  }
  return { timezone: source.timezone, candidateCount: candidates.length, list, check };
}
