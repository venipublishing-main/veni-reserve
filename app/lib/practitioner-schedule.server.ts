import { checkConstraints, resolveConstraints, unconnectedConstraints, type ConstraintRegistry } from "./location-constraints.server.ts";
import { occupancyQuery, practitionerOccupancy, unconnectedSources, type OccupancyRegistry } from "./occupancy.server.ts";
import { practitionerDay, type BookingWindow, type DatedExclusion, type ExtraWorkingPeriod, type PractitionerDayInput, type WorkingPeriod } from "../features/booking/availability.ts";

type ScheduleKey = { target: string; practitioner: string; on_date: string };
type LocatedDayKey = ScheduleKey & { location: string };
type ReadSchedule<K> = (query: K) => Promise<Response>;
type RemainingRules = Omit<PractitionerDayInput, "staffId" | "staffPeriods" | "timezone" | "date" | "exclusions" | "extraPeriods">;

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function period(value: unknown): value is WorkingPeriod {
  return record(value) && typeof value.opens === "number" && typeof value.closes === "number" &&
    Number.isInteger(value.opens) && Number.isInteger(value.closes) && value.opens >= 0 &&
    value.opens < value.closes && value.closes <= 1440;
}

function scheduleInput(day: Record<string, unknown>, query: ScheduleKey, rules: RemainingRules): PractitionerDayInput {
  if (day.tenant_id !== query.target || day.staff_id !== query.practitioner || day.date !== query.on_date ||
    typeof day.timezone !== "string" || !day.timezone || typeof day.revision !== "number" || !Number.isSafeInteger(day.revision) || day.revision < 0 ||
    !Array.isArray(day.periods) || !day.periods.every(period)) {
    throw new Error("Invalid practitioner schedule response");
  }
  return { ...rules, extraPeriods: [], date: day.date, timezone: day.timezone, staffId: day.staff_id, staffPeriods: day.periods };
}

export async function readProjection<K>(read: ReadSchedule<K>, query: K) {
  const response = await read(query);
  if (!response.ok) throw new Error("Practitioner schedule unavailable (HTTP " + response.status + ")");
  const day: unknown = await response.json();
  if (!record(day)) throw new Error("Invalid practitioner schedule response");
  return day;
}

/** Recurring-only M3.2 projection. */
export async function readPractitionerDay(read: ReadSchedule<ScheduleKey>, query: ScheduleKey, rules: RemainingRules) {
  return practitionerDay(scheduleInput(await readProjection(read, query), query, rules));
}

/** Use reserve_read_availability_day with the user's token. The single RPC reads
 * recurring hours and active exceptions from the same database snapshot. */
export async function readAvailabilityDay(read: ReadSchedule<LocatedDayKey>, query: LocatedDayKey, rules: RemainingRules) {
  return evaluateLocatedDay(await readProjection(read, query), query, rules);
}

function evaluateLocatedDay(day: Record<string, unknown>, query: LocatedDayKey, rules: RemainingRules, window?: BookingWindow) {
  const input = scheduleInput(day, query, rules);
  if (day.location_id !== query.location || !Array.isArray(day.exclusions)) throw new Error("Invalid dated availability response");
  const exclusions: DatedExclusion[] = day.exclusions.map((e: unknown) => {
    if (!record(e) || typeof e.start !== "number" || !Number.isSafeInteger(e.start) ||
      typeof e.end !== "number" || !Number.isSafeInteger(e.end) || e.start >= e.end) throw new Error("Invalid exclusion interval");
    if (e.staff_id === query.practitioner && e.location_id === null) return { kind: "practitioner_absent", start: e.start, end: e.end };
    if (e.location_id === query.location && e.staff_id === null) return { kind: "location_closed", start: e.start, end: e.end };
    throw new Error("Invalid exclusion subject");
  });
  // Earlier snapshots omit extra_periods. A present but malformed grant fails closed.
  const rows: unknown = day.extra_periods === undefined ? [] : day.extra_periods;
  if (!Array.isArray(rows)) throw new Error("Invalid extra availability response");
  const extraPeriods: ExtraWorkingPeriod[] = rows.map((row: unknown) => {
    if (!record(row) || row.staff_id !== query.practitioner || row.location_id !== null ||
      !uuid(row.exception_id) || !bounded(row.revision, 1, 2147483647) ||
      typeof row.timezone !== "string" || !row.timezone || typeof row.local_date !== "string" ||
      !bounded(row.opens, 0, 1439) || !bounded(row.closes, row.opens + 1, 1440) ||
      typeof row.start !== "number" || typeof row.end !== "number" || !Number.isSafeInteger(row.start) ||
      !Number.isSafeInteger(row.end) || row.start >= row.end) throw new Error("Invalid extra availability period");
    return { date: row.local_date, timezone: row.timezone, start: row.start, end: row.end, opens: row.opens, closes: row.closes };
  });
  return practitionerDay({ ...input, exclusions, extraPeriods }, window);
}

export type ServiceDayQuery = LocatedDayKey & { service: string; mode: "NAMED" | "NO_PREFERENCE" };
export type ServiceDayContext = Pick<RemainingRules, "interval">;
const structuralReasons = [
  "service_inactive", "practitioner_inactive", "location_inactive", "service_offline", "practitioner_offline",
  "practitioner_hidden", "no_preference_disabled", "staff_service_unavailable", "staff_location_unavailable",
  "service_location_unavailable", "staff_service_offline",
] as const;
export type ServiceDayRejection = typeof structuralReasons[number];

function structuralReason(value: unknown): value is ServiceDayRejection {
  return structuralReasons.some(reason => reason === value);
}

function bounded(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

export function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

/** One private reserve_read_service_day RPC using the caller's Reserve session. */
export async function readServiceDay(read: ReadSchedule<ServiceDayQuery>, query: ServiceDayQuery, context: ServiceDayContext | (() => ServiceDayContext),
  registry: OccupancyRegistry = unconnectedSources, constraints: ConstraintRegistry = unconnectedConstraints) {
  const day = await readProjection(read, query);
  const load = practitionerOccupancy(registry, { tenantId: query.target, staffId: query.practitioner }, [query.on_date]);
  const evaluation = await evaluateServiceDay(day, query, context, load);
  if (!evaluation.eligible || !evaluation.bookingWindow) return evaluation;
  const { bookingWindow, serviceRules } = evaluation;
  const range = occupancyQuery({tenantId:query.target,staffId:query.practitioner},query.on_date,String(day.timezone),
    bookingWindow.evaluatedAt,serviceRules.durationMinutes,serviceRules.bufferBeforeMinutes,serviceRules.bufferAfterMinutes);
  const limits = range ? await resolveConstraints({tenantId:query.target,serviceId:query.service,locationId:query.location,
    start:range.start,end:range.end,evaluatedAt:range.evaluatedAt,timezone:bookingWindow.timezone},[query.practitioner],constraints)
    : () => "constraints_unavailable" as const;
  const check = (minute: number) => checkConstraints(evaluation.check(minute),query.practitioner,limits);
  return { ...evaluation, check, list: () => evaluation.list().filter(minute => check(minute).ok) };
}

export async function evaluateServiceDay(day: Record<string, unknown>, query: ServiceDayQuery, context: ServiceDayContext | (() => ServiceDayContext),
  loadOccupancy: ReturnType<typeof practitionerOccupancy>) {
  if (![query.target, query.service, query.practitioner, query.location].every(uuid) ||
    day.tenant_id !== query.target || day.service_id !== query.service || day.staff_id !== query.practitioner ||
    day.location_id !== query.location || day.date !== query.on_date || day.mode !== query.mode ||
    (day.mode !== "NAMED" && day.mode !== "NO_PREFERENCE")) throw new Error("Invalid service day identity");
  if (day.eligible === false && structuralReason(day.reason)) {
    const reason = day.reason;
    const check: (minute: number) => { ok: false; reason: ServiceDayRejection } = () => ({ ok: false, reason });
    return { eligible: false as const, reason, list: (): number[] => [], check };
  }
  if (day.eligible !== true || day.reason !== undefined || day.online_bookable !== true ||
    !bounded(day.duration_minutes, 1, 10080) || !bounded(day.buffer_before_minutes, 0, 1440) ||
    !bounded(day.buffer_after_minutes, 0, 1440) ||
    !(day.min_notice_minutes === null || bounded(day.min_notice_minutes, 0, 525600)) ||
    !(day.max_advance_days === null || bounded(day.max_advance_days, 1, 3650)) ||
    !Array.isArray(day.exclusions) || !day.exclusions.every(e => record(e) && uuid(e.exception_id) && bounded(e.revision, 1, 2147483647))) {
    throw new Error("Invalid effective service rules");
  }
  const serviceRules = { durationMinutes: day.duration_minutes, bufferBeforeMinutes: day.buffer_before_minutes,
    bufferAfterMinutes: day.buffer_after_minutes, onlineBookable: true as const,
    minNoticeMinutes: day.min_notice_minutes, maxAdvanceDays: day.max_advance_days };
  const policy = day.booking_window;
  const bookingWindow = record(policy) && typeof policy.timezone === "string" && policy.timezone.length > 0 &&
    bounded(policy.evaluated_at, 0, Number.MAX_SAFE_INTEGER) && bounded(policy.min_notice_minutes, 0, 525600) &&
    bounded(policy.max_advance_days, 1, 3650) && typeof policy.earliest === "number" &&
    policy.earliest === policy.evaluated_at + policy.min_notice_minutes * 60_000 &&
    bounded(policy.latest, 0, Number.MAX_SAFE_INTEGER)
    ? { timezone: policy.timezone, evaluatedAt: policy.evaluated_at, minNoticeMinutes: policy.min_notice_minutes,
      maxAdvanceDays: policy.max_advance_days, earliest: policy.earliest, latest: policy.latest } : null;
  const occupancy = bookingWindow && typeof day.timezone === "string" ? await loadOccupancy(
    day.timezone, bookingWindow.evaluatedAt, serviceRules.durationMinutes, serviceRules.bufferBeforeMinutes,
    serviceRules.bufferAfterMinutes) : null;
  // NaN uses the evaluator's invalid_configuration result for an unresolved policy.
  const evaluation = evaluateLocatedDay(day, query, { interval: (typeof context === "function" ? context() : context).interval, occupied: occupancy?.occupied ?? [],
    occupancyUnavailable: !occupancy?.available,
    ...serviceRules, earliest: NaN }, bookingWindow ?? undefined);
  return { eligible: true as const, timezone: String(day.timezone), serviceRules, bookingWindow, ...evaluation };
}
