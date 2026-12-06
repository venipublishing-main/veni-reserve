import { tenantIdPattern } from "./workspace-context.ts";

export type Move = {
  service: string;
  location: string;
  practitioner: string;
  start_ms: number;
  review: string;
};
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const id = (v: unknown): v is string =>
  typeof v === "string" && tenantIdPattern.test(v);
const digest = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const instant = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isSafeInteger(v) &&
  v >= 0 &&
  v <= 253402127999999 &&
  v % 60000 === 0;
export function isMove(v: unknown): v is Move {
  return (
    record(v) &&
    Object.keys(v).length === 5 &&
    id(v.service) &&
    id(v.location) &&
    id(v.practitioner) &&
    instant(v.start_ms) &&
    digest(v.review)
  );
}
export const moveFailures: Record<string, string> = {
  terms_changed:
    "The agreed price, currency, duration or buffers have changed. This appointment requires a separate terms review.",
  preview_changed:
    "The reviewed availability has expired or changed. Select a time again.",
  assignment_changed:
    "The reviewed assignment has changed. Read the current appointment.",
  capacity_conflict: "That time is occupied. Choose another available time.",
  operating_envelope: "This change exceeds the practice's approved staffing or location limits.",
  ineligible:
    "This service, practitioner and location are no longer eligible together.",
  required_source_unavailable: "A required scheduling source is unavailable.",
  policy_unavailable: "The scheduling policy is unavailable.",
  unavailable_start: "That time is no longer available.",
  booking_window: "That time is outside the current booking window.",
};
export function validMoveDate(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\d$/.test(value) &&
    value >= "1900-01-01" &&
    value <= "2100-12-31" &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
function display(value: unknown) {
  if (!record(value)) throw Error("Invalid proposal");
  function label(k: string, zone = false) {
    const s = (value as Record<string, unknown>)[k];
    if (typeof s !== "string" || !s.trim() || s.length > 160)
      throw Error("Invalid label");
    if (zone) new Intl.DateTimeFormat("en", { timeZone: s });
    return s;
  }
  function number(k: string) {
    const n = (value as Record<string, unknown>)[k];
    if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
      throw Error("Invalid booking policy");
    return n;
  }
  return {
    service_name: label("service_name"),
    staff_name: label("staff_name"),
    location_name: label("location_name"),
    practitioner_timezone: label("practitioner_timezone", true),
    location_timezone: label("location_timezone", true),
    duration_minutes: number("duration_minutes"),
    buffer_before_minutes: number("buffer_before_minutes"),
    buffer_after_minutes: number("buffer_after_minutes"),
    notice_minutes: number("notice_minutes"),
    horizon_days: number("horizon_days"),
    grid_minutes: number("grid_minutes"),
  };
}
export function projectMoveDay(
  v: unknown,
  revision: number,
  day: string | null,
) {
  if (
    !record(v) ||
    !validMoveDate(v.date) ||
    (day !== null && v.date !== day) ||
    v.revision !== revision ||
    !id(v.service) ||
    !id(v.location) ||
    !id(v.practitioner) ||
    typeof v.timezone !== "string" ||
    typeof v.business_timezone !== "string" ||
    !Array.isArray(v.starts) ||
    v.starts.length > 1440 ||
    !v.starts.every((ms, i, list) => instant(ms) && (!i || ms > list[i - 1])) ||
    (v.starts.length
      ? !digest(v.review) || !v.proposed
      : v.review !== null || v.proposed !== null)
  )
    throw Error("Invalid appointment move day");
  for (const zone of [v.timezone, v.business_timezone])
    new Intl.DateTimeFormat("en", { timeZone: zone });
  return {
    date: v.date,
    timezone: v.timezone,
    business_timezone: v.business_timezone,
    revision,
    service: v.service,
    location: v.location,
    practitioner: v.practitioner,
    starts: v.starts as number[],
    review: v.review as string | null,
    original: display(v.original),
    proposed: v.proposed === null ? null : display(v.proposed),
  };
}
export type MoveDay = ReturnType<typeof projectMoveDay>;

export function projectMovePractitioners(value: unknown, revision: number) {
  if (
    !record(value) ||
    value.revision !== revision ||
    !id(value.current) ||
    !Array.isArray(value.practitioners)
  )
    throw Error("Invalid practitioner choices");
  const seen = new Set([value.current]);
  const practitioners = value.practitioners.map((entry: unknown) => {
    if (
      !record(entry) ||
      !id(entry.id) ||
      seen.has(entry.id) ||
      typeof entry.label !== "string" ||
      !entry.label.trim() ||
      entry.label.length > 160
    )
      throw Error("Invalid practitioner choice");
    seen.add(entry.id);
    return { id: entry.id, label: entry.label };
  });
  return { current: value.current, revision, practitioners };
}
