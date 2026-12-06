import { record, uuid } from "./practitioner-schedule.server.ts";

type Identity = { target: string; booking: string; expected: number; request_key: string };
type Move = {
  service: string | null;
  location: string | null;
  start_ms: number;
} & ({ selection: "NAMED"; practitioner: string } | { selection: "NO_PREFERENCE"; practitioner: null });

export type AppointmentChange =
  | { operation: "rescheduled"; args: Identity & Move }
  | { operation: "cancelled"; args: Identity & { reason: "CUSTOMER_REQUEST" | "BUSINESS_REQUEST" | "DUPLICATE" | "OTHER" } }
  | { operation: "status_changed"; args: Identity & { new_status: "CHECKED_IN" | "IN_PROGRESS" | "COMPLETED" | "NO_SHOW" } }
  | { operation: "confirmation_changed"; args: Identity & { new_confirmation: "NOT_REQUIRED" | "PENDING" | "CONFIRMED" | "DECLINED" } };

const commands = {
  rescheduled: "reschedule_operator_appointment",
  cancelled: "cancel_operator_appointment",
  status_changed: "transition_operator_appointment",
  confirmation_changed: "confirm_operator_appointment",
} as const;

const failures = ["reviewed_rescheduling_required","preview_changed","assignment_changed","terms_changed","invalid_input", "unauthorized", "subject_unavailable", "invalid_state", "too_early", "no_change",
  "revision_conflict", "idempotency_conflict", "operating_envelope", "ineligible", "booking_window", "unavailable_start", "capacity_conflict",
  "policy_unavailable", "required_source_unavailable", "unsupported_operation", "transaction_unavailable"] as const;

type Result =
  | { ok: true; receipt: { appointment_id: string; revision: number; operation: AppointmentChange["operation"] } }
  | { ok: false; reason: typeof failures[number] | "outcome_unknown" | "retry_exhausted" };
type Transport = (rpc: typeof commands[keyof typeof commands], args: AppointmentChange["args"]) => Promise<Response>;

/** Retry only aborted transactions. An uncertain transport outcome requires replay of the same command and key. */
export async function changeOperatorAppointment(call: Transport, change: AppointmentChange): Promise<Result> {
  const { operation, args } = change;
  if (!Object.hasOwn(commands, operation)) return { ok: false, reason: "unsupported_operation" };
  const command = commands[operation];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await call(command, args);
      if (response.status === 401 || response.status === 403) return { ok: false, reason: "unauthorized" };
      const body: unknown = await response.json();
      if (!record(body)) return { ok: false, reason: "outcome_unknown" };
      if (response.ok) {
        if (!uuid(body.appointment_id) || body.appointment_id !== args.booking || body.operation !== operation ||
            body.revision !== args.expected + 1) return { ok: false, reason: "outcome_unknown" };
        return { ok: true, receipt: { appointment_id: body.appointment_id, revision: args.expected + 1, operation } };
      }
      if (body.code === "40001" || body.code === "40P01") continue;
      if (body.code === "22P02" || body.code === "PGRST202") return { ok: false, reason: "invalid_input" };
      return { ok: false, reason: failures.find(reason => reason === body.message) ?? "outcome_unknown" };
    } catch {
      return { ok: false, reason: "outcome_unknown" };
    }
  }
  return { ok: false, reason: "retry_exhausted" };
}
