import { tenantIdPattern } from "./workspace-context";
import type { Detail } from "./appointment-detail";

export const commands = {
  confirmation: {
    event: "confirmation_changed",
    rpc: "confirm_pending_appointment",
    label: "Confirmation",
    action: "Mark confirmed",
    recorded: "Confirmation recorded",
    lookup: "Check confirmation receipt",
    allowed: mayConfirm,
  },
  "check-in": {
    target: "CHECKED_IN",
    event: "status_changed",
    rpc: "check_in_appointment",
    label: "Check-in",
    action: "Check in",
    recorded: "Check-in recorded",
    lookup: "Review check-in receipt",
    allowed: mayCheckIn,
  },
  "start-service": {
    target: "IN_PROGRESS",
    event: "status_changed",
    rpc: "start_service_appointment",
    label: "Service start",
    action: "Start service",
    recorded: "Service started",
    lookup: "Review service start receipt",
    allowed: mayStartService,
  },
  "complete-service": {
    target: "COMPLETED",
    event: "status_changed",
    rpc: "complete_service_appointment",
    label: "Service completion",
    action: "Complete service",
    recorded: "Service completed",
    lookup: "Review completion receipt",
    allowed: mayCompleteService,
  },
} as const;
export type Operation = keyof typeof commands;
export const operations = Object.keys(commands) as Operation[];
export function isOperation(value: string): value is Operation {
  return Object.hasOwn(commands, value);
}
export type AppointmentDecision = { expected: number; request_key: string };
export function decisionFrom(value: unknown): AppointmentDecision | null {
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
export function mutationAuthority(capabilities: string[]) {
  return [
    "tenant.read",
    "appointments.read_all",
    "appointments.update_all",
  ].every((code) => capabilities.includes(code));
}
export function mayConfirm(capabilities: string[], detail: Detail) {
  return (
    mutationAuthority(capabilities) &&
    ["SCHEDULED", "CHECKED_IN", "IN_PROGRESS"].includes(detail.status) &&
    detail.confirmation === "PENDING"
  );
}
export function mayCheckIn(capabilities: string[], detail: Detail) {
  return mutationAuthority(capabilities) && detail.status === "SCHEDULED";
}
export function mayStartService(capabilities: string[], detail: Detail) {
  return mutationAuthority(capabilities) && detail.status === "CHECKED_IN";
}
export function mayCompleteService(capabilities: string[], detail: Detail) {
  return mutationAuthority(capabilities) && detail.status === "IN_PROGRESS";
}
export function receiptMatches(
  value: unknown,
  booking: string,
  expected: number,
  operation: Operation,
) {
  return (
    !!value &&
    typeof value === "object" &&
    "appointment_id" in value &&
    value.appointment_id === booking &&
    "operation" in value &&
    value.operation === commands[operation].event &&
    (operation === "start-service" || operation === "complete-service"
      ? "target_status" in value &&
        value.target_status === commands[operation].target
      : !("target_status" in value)) &&
    "revision" in value &&
    value.revision === expected + 1
  );
}
export const mutationResource =
  /^appointments\/[0-9a-f-]{36}\/(?:confirmation|check-in|start-service|complete-service)(?:\/receipt)?$/i;
