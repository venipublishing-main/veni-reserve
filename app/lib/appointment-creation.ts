import { assistedProof } from "./assisted-booking";
import { tenantIdPattern } from "./workspace-context";

export type CreationAssignment = {
  customer: string;
  service: string;
  location: string;
  practitioner: string;
  start_ms: number;
};
export type CreationDecision = CreationAssignment & {
  request_key: string;
  review: string;
};
export type CreationReview = {
  customer_name: string;
  service_name: string;
  location_name: string;
  staff_name: string;
  business_timezone: string;
  practitioner_timezone: string;
  location_timezone: string;
  start_ms: number;
  duration_minutes: number;
  buffer_before_minutes: number;
  buffer_after_minutes: number;
  notice_minutes: number;
  horizon_days: number;
  grid_minutes: number;
  review: string;
};
export type BookingChoice = {
  id: string;
  label: string;
  phone_suffix?: string | null;
};
export type CreationReceipt = {
  appointment_id: string;
  booking_ref: string;
  staff_id: string;
  start_ms: number;
};
export const creationErrors: Record<string, string> = {
  offer_still_current:
    "The reviewed booking is still valid. Re-enter the exact responses, or check again after its ten-minute review period.",
  invalid_input: "Check the booking responses and contact destination.",
  evidence_required:
    "This booking requires answers or consent that the operator workflow cannot collect.",
  offer_changed:
    "The reviewed offer has changed or expired. Review the booking again.",
  capacity_conflict: "That time has been taken. Choose another available time.",
  unavailable_start: "That time is no longer available.",
  booking_window: "That time is outside the current booking window.",
  required_source_unavailable:
    "A required availability or capacity source is unavailable.",
  policy_unavailable: "Booking settings are unavailable.",
  subject_unavailable: "The selected record is unavailable in this business.",
  operating_envelope: "This booking is outside the practice's approved staffing or location limits.",
  ineligible: "This combination is no longer eligible.",
  idempotency_conflict: "This operation key belongs to a different decision.",
  access_denied: "Your booking access has changed.",
};
export const isId = (v: unknown): v is string =>
  typeof v === "string" && tenantIdPattern.test(v);
export const isStart = (v: unknown): v is number =>
  typeof v === "number" &&
  Number.isSafeInteger(v) &&
  v >= 0 &&
  v <= 253402127999999 &&
  v % 60000 === 0;
export function creationDecision(value: unknown): CreationDecision | null {
  if (!value || typeof value !== "object") return null;
  const d = value as CreationDecision;
  if (
    Object.keys(d).length !== 7 ||
    ![d.customer, d.service, d.location, d.practitioner, d.request_key].every(
      isId,
    ) ||
    !isStart(d.start_ms) ||
    typeof d.review !== "string" ||
    (!/^[0-9]{1,12}\.[0-9a-f]{64}$/.test(d.review) &&
      !assistedProof.test(d.review))
  )
    return null;
  return d;
}
export function creationReceipt(
  v: unknown,
  d: CreationAssignment,
): CreationReceipt | null {
  if (!v || typeof v !== "object") return null;
  const r = v as CreationReceipt;
  return isId(r.appointment_id) &&
    r.staff_id === d.practitioner &&
    r.start_ms === d.start_ms &&
    typeof r.booking_ref === "string" &&
    /^VR-[0-9A-F]{20}$/.test(r.booking_ref)
    ? {
        appointment_id: r.appointment_id,
        staff_id: r.staff_id,
        start_ms: r.start_ms,
        booking_ref: r.booking_ref,
      }
    : null;
}
