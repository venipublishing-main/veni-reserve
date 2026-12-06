import { changeOperatorAppointment } from "./operator-appointment.server";
import {
  commands,
  decisionFrom,
  receiptMatches,
  type Operation,
} from "./appointment-decision";
import { privateHeaders } from "./product-access.server";

export async function mutateFromWorkspace(
  request: Request,
  target: string,
  booking: string,
  lookup: boolean,
  call: (args: object) => Promise<Response>,
  operation: Operation,
) {
  const json = (value: object, status = 200) =>
    Response.json(value, { status, headers: privateHeaders });
  if (request.method !== "POST")
    return json({ error: "method_unavailable" }, 405);
  const decision = decisionFrom(
    await request.json().catch(() => null),
    operation,
  );
  if (!decision) return json({ error: "invalid_decision" }, 400);
  const { move, ...identity } = decision;
  const args = { target, booking, ...identity, ...move };
  if (lookup) {
    const response = await call({ ...args, receipt_only: true });
    if (response.status === 403 || response.status === 401)
      return json({ error: "access_denied" }, 403);
    const result = await response.json<{
      recorded?: boolean;
      message?: string;
    }>();
    if (response.ok && result.recorded === false)
      return json({ recorded: false });
    if (
      response.ok &&
      receiptMatches(
        result,
        booking,
        args.expected,
        operation,
        decision.reason,
        move,
      )
    )
      return json({ revision: args.expected + 1 });
    if (response.status === 409 && result.message === "idempotency_conflict")
      return json({ error: "idempotency_conflict" }, 409);
    return json({ error: "dependency_unavailable" }, 503);
  }

  const outcome = await changeOperatorAppointment(
    async () => {
      const response = await call({ ...args, receipt_only: false });
      // An unavailable PostgREST routine is a dependency failure.
      if (response.status === 404)
        throw Error("Appointment dependency unavailable");
      if (
        response.ok &&
        !receiptMatches(
          await response.clone().json(),
          booking,
          args.expected,
          operation,
          decision.reason,
          move,
        )
      )
        throw Error("Unexpected appointment receipt");
      return response;
    },
    operation === "reschedule" && move
      ? {
          operation: "rescheduled",
          args: { ...args, ...move, selection: "NAMED" },
        }
      : operation === "cancel"
        ? {
            operation: "cancelled",
            args: { ...args, reason: decision.reason! },
          }
        : operation !== "confirmation" && operation !== "reschedule"
          ? {
              operation: "status_changed",
              args: {
                ...args,
                new_status: commands[operation].target,
              },
            }
          : {
              operation: "confirmation_changed",
              args: { ...args, new_confirmation: "CONFIRMED" },
            },
  );
  if (outcome.ok) return json({ revision: outcome.receipt.revision });
  switch (outcome.reason) {
    case "unauthorized":
      return json({ error: "access_denied" }, 403);
    case "subject_unavailable":
      return json({ error: "appointment_unavailable" }, 422);
    case "revision_conflict":
    case "terms_changed":
    case "assignment_changed":
    case "preview_changed":
    case "operating_envelope":
    case "ineligible":
    case "policy_unavailable":
    case "required_source_unavailable":
    case "capacity_conflict":
    case "unavailable_start":
    case "booking_window":
    case "too_early":
    case "invalid_state":
    case "idempotency_conflict":
    case "no_change":
      return json({ error: outcome.reason }, 409);
    default:
      return json({ error: "outcome_unverified" }, 503);
  }
}
