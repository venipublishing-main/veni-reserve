import { tenantIdPattern } from "./workspace-context";
import type { Detail } from "./appointment-detail";

export type ConfirmationDecision = { expected: number; request_key: string };
export function decisionFrom(value: unknown): ConfirmationDecision | null {
  if (
    !value ||
    typeof value !== "object" ||
    Object.keys(value).length !== 2 ||
    !("expected" in value) ||
    typeof value.expected !== "number" ||
    !Number.isInteger(value.expected) ||
    value.expected < 1 ||
    value.expected >= 2147483647 ||
    !("request_key" in value) ||
    typeof value.request_key !== "string" ||
    !tenantIdPattern.test(value.request_key)
  )
    return null;
  return { expected: value.expected, request_key: value.request_key };
}
export function confirmationAuthority(capabilities: string[]) {
  return [
    "tenant.read",
    "appointments.read_all",
    "appointments.update_all",
  ].every((code) => capabilities.includes(code));
}
export function mayConfirm(capabilities: string[], detail: Detail) {
  return (
    confirmationAuthority(capabilities) &&
    ["SCHEDULED", "CHECKED_IN", "IN_PROGRESS"].includes(detail.status) &&
    detail.confirmation === "PENDING"
  );
}
export function receiptMatches(
  value: unknown,
  booking: string,
  expected: number,
) {
  return (
    !!value &&
    typeof value === "object" &&
    "appointment_id" in value &&
    value.appointment_id === booking &&
    "operation" in value &&
    value.operation === "confirmation_changed" &&
    "revision" in value &&
    value.revision === expected + 1
  );
}
export const confirmationResource =
  /^appointments\/[0-9a-f-]{36}\/confirmation(?:\/receipt)?$/i;
