import { MoveAppointment } from "./move-appointment";
import { moveFailures, type Move } from "../../lib/appointment-move";
import { useEffect, useRef, useState } from "react";
import {
  commands,
  cancellationReasons,
  isCancellationReason,
  type CancellationReason,
  operations,
  type Operation,
  mutationAuthority,
  decisionFrom,
  type AppointmentDecision,
} from "../../lib/appointment-decision";
import type { Detail } from "../../lib/appointment-detail";
import { useWorkspaceRequest } from "./workspace-request";

export function AppointmentDecisions({
  subject,
  tenant,
  booking,
  capabilities,
  detail,
  refresh,
}: {
  subject: string;
  tenant: string;
  booking: string;
  capabilities: string[];
  detail: Detail | null;
  refresh: () => void;
}) {
  const request = useWorkspaceRequest();
  const scope = subject + "." + tenant + "." + booking + ".";
  const prefix = (operation: Operation) => "reserve." + operation + "." + scope;
  type Pending = AppointmentDecision & { operation: Operation };
  const [pending, setPending] = useState<Pending | null>(null),
    [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(""),
    [missing, setMissing] = useState(false),
    [notice, setNotice] = useState("");
  const [reviewRevision, setReviewRevision] = useState<number | null>(null);
  const [review, setReview] = useState<{
    operation: "cancel" | "no-show";
    revision: number;
  } | null>(null);
  const [moveRevision, setMoveRevision] = useState<number | null>(null);
  const [reason, setReason] = useState<CancellationReason | "">("");
  const locked = useRef(false),
    alive = useRef(false);
  function readPending(): Pending | null {
    const keys = Object.keys(localStorage).sort();
    for (const operation of operations) {
      const key = keys.find((key) => key.startsWith(prefix(operation)));
      if (!key) continue;
      const decision = decisionFrom(
        JSON.parse(localStorage.getItem(key) ?? "null"),
        operation,
      );
      if (!decision || prefix(operation) + decision.request_key !== key)
        throw Error("Invalid local decision");
      return { ...decision, operation };
    }
    return null;
  }
  useEffect(() => {
    alive.current = true;
    function load() {
      if (locked.current) return;
      try {
        setPending(readPending());
        setMissing(false);
        setLoaded(true);
      } catch {
        setLoaded(false);
        setNotice(
          "The appointment decision record is unavailable on this device.",
        );
      }
    }
    const storage = (e: StorageEvent) => {
      if (
        e.key === null ||
        operations.some((op) => e.key?.startsWith(prefix(op)))
      ) {
        load();
        if (e.newValue === null) refresh();
      }
    };
    load();
    window.addEventListener("storage", storage);
    return () => {
      alive.current = false;
      window.removeEventListener("storage", storage);
    };
  }, [scope]);
  const authorized =
    mutationAuthority(capabilities) ||
    mutationAuthority(capabilities, "cancel");
  function beginReview(operation: Operation, revision: number) {
    if (operation === "reschedule") {
      setNotice("");
      setMoveRevision(revision);
      return;
    }
    if (operation === "cancel" || operation === "no-show") {
      setReason("");
      setReview({ operation, revision });
    } else if (operation === "complete-service") {
      setReviewRevision(revision);
    } else {
      void submit(operation, "new");
    }
  }
  async function submit(
    operation: Operation,
    mode: "new" | "lookup" | "retry",
    move?: Move,
  ) {
    if (
      !mutationAuthority(capabilities, operation) ||
      !loaded ||
      locked.current
    )
      return;
    if (
      mode === "new" &&
      (operation === "cancel" || operation === "no-show") &&
      ((operation === "cancel" && !reason) ||
        !detail ||
        review?.operation !== operation ||
        detail.revision !== review.revision)
    )
      return;
    if (
      mode === "new" &&
      operation === "reschedule" &&
      (!move || !detail || moveRevision !== detail.revision)
    )
      return;
    setMoveRevision(null);
    setReview(null);
    if (
      mode === "new" &&
      operation === "complete-service" &&
      (!detail || detail.revision !== reviewRevision)
    )
      return;
    setReviewRevision(null);
    const label = commands[operation].label;
    locked.current = true;
    setBusy(
      mode === "lookup"
        ? "Checking the " + label.toLowerCase() + " receipt…"
        : "Recording " + label.toLowerCase() + "…",
    );
    setNotice("");
    try {
      let decision = readPending();
      if (mode === "new") {
        if (decision) {
          setPending(decision);
          return;
        }
        if (!detail || !commands[operation].allowed(capabilities, detail))
          return;
        decision = {
          operation,
          ...(operation === "reschedule" && move ? { move } : {}),
          ...(operation === "cancel" && reason ? { reason } : {}),
          expected: detail.revision,
          request_key: crypto.randomUUID(),
        };
        // Retain the reviewed revision and any required reason. Each tab owns
        // its own key, so uncertainty in one tab cannot overwrite another.
        try {
          localStorage.setItem(
            prefix(operation) + decision.request_key,
            JSON.stringify({
              expected: decision.expected,
              request_key: decision.request_key,
              reason: decision.reason,
              move: decision.move,
            }),
          );
        } catch {
          setNotice(
            "Unable to save a recovery key. The appointment action was not submitted.",
          );
          return;
        }
      } else if (
        !decision ||
        decision.operation !== operation ||
        decision.request_key !== pending?.request_key
      ) {
        setPending(decision);
        setMissing(false);
        refresh();
        return;
      }
      setPending(decision);
      setMissing(false);
      const lookup = mode === "lookup";
      const response = await request(
        "/api/workspace/tenants/" +
          tenant +
          "/appointments/" +
          booking +
          "/" +
          operation +
          (lookup ? "/receipt" : ""),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            expected: decision.expected,
            request_key: decision.request_key,
            reason: decision.reason,
            move: decision.move,
          }),
        },
      );
      const body = await response.json<{
        recorded?: boolean;
        revision?: number;
        error?: string;
      }>();
      if (!alive.current) return;
      if (response.status === 401 || response.status === 403) {
        setNotice(
          "Access restricted. Current permission is required to verify this decision.",
        );
        refresh();
        return;
      }
      if (response.status >= 500) {
        setNotice(
          "Appointment service unavailable. " +
            label +
            " outcome unverified. Check the original receipt.",
        );
        return;
      }
      if (response.ok && lookup && body.recorded === false) {
        setMissing(true);
        setNotice(
          "No committed receipt was visible. You can retry the original decision.",
        );
        return;
      }
      if (response.ok && body.revision === decision.expected + 1) {
        setNotice(
          (mode === "new"
            ? commands[operation].recorded
            : label + " receipt verified") +
            " at revision " +
            body.revision +
            ".",
        );
      } else if (
        (response.status === 409 && body.error === "idempotency_conflict") ||
        (!lookup &&
          ((response.status === 409 &&
            [
              "revision_conflict",
              "invalid_state",
              "no_change",
              "too_early",
              ...Object.keys(moveFailures),
            ].includes(body.error ?? "")) ||
            (response.status === 422 &&
              body.error === "appointment_unavailable")))
      ) {
        setNotice(
          body.error && Object.hasOwn(moveFailures, body.error)
            ? moveFailures[body.error]
            : body.error === "too_early"
              ? "The arrival grace period has not elapsed. Review the updated appointment."
              : body.error === "invalid_state"
                ? label + " is unavailable in the current appointment state."
                : label +
                  " could not be applied to the reviewed revision. Read the current appointment.",
        );
      } else {
        throw Error("Unverified response");
      }
      localStorage.removeItem(prefix(operation) + decision.request_key);
      setPending(readPending());
      refresh();
    } catch {
      if (alive.current)
        setNotice(
          label +
            " outcome unverified. Check the original receipt before continuing.",
        );
    } finally {
      locked.current = false;
      if (alive.current) setBusy("");
    }
  }
  if (!authorized)
    return detail ? (
      <p>
        Read-only appointment. Your role cannot change its lifecycle or
        confirmation.
      </p>
    ) : null;
  return (
    <div className="appointment-decisions">
      {pending && !mutationAuthority(capabilities, pending.operation) ? (
        <p>
          Access restricted. Your outstanding{" "}
          {commands[pending.operation].label.toLowerCase()} decision requires
          its original permission to verify.
        </p>
      ) : pending ? (
        <>
          <p>
            {commands[pending.operation].label} decision for revision{" "}
            {pending.expected}
            {pending.reason && " · " + cancellationReasons[pending.reason]}
          </p>
          <button
            disabled={!!busy}
            onClick={() => void submit(pending.operation, "lookup")}
          >
            {commands[pending.operation].lookup}
          </button>
          {missing && (
            <button
              disabled={!!busy}
              onClick={() => void submit(pending.operation, "retry")}
            >
              Retry original {commands[pending.operation].label.toLowerCase()}
            </button>
          )}
        </>
      ) : (
        detail &&
        (moveRevision === detail.revision &&
        commands.reschedule.allowed(capabilities, detail) ? (
          <MoveAppointment
            key={scope + detail.revision}
            canSelect={capabilities.includes("staff.read")}
            tenant={tenant}
            booking={booking}
            detail={detail}
            dismiss={() => setMoveRevision(null)}
            commit={(move) => void submit("reschedule", "new", move)}
          />
        ) : review?.revision === detail.revision &&
          commands[review.operation].allowed(capabilities, detail) ? (
          <fieldset
            className="cancellation-review"
            onFocus={(event) =>
              event.target.scrollIntoView({ block: "nearest" })
            }
          >
            <legend>
              {review.operation === "cancel"
                ? "Cancel this appointment?"
                : "Mark this appointment as a no-show?"}
            </legend>
            <p>
              {detail.service} · {detail.practitioner} · {detail.location}
            </p>
            <p>
              Booking {detail.reference} · Revision {detail.revision} ·{" "}
              {new Intl.DateTimeFormat(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone: detail.timezone,
              }).format(detail.start)}{" "}
              ({detail.timezone})
            </p>
            {review.operation === "cancel" ? (
              <>
                <p>
                  Cancellation records the appointment as cancelled and releases
                  its active booking capacity.
                </p>
                <label>
                  Cancellation reason{" "}
                  <select
                    value={reason}
                    onChange={(e) =>
                      setReason(
                        isCancellationReason(e.target.value)
                          ? e.target.value
                          : "",
                      )
                    }
                  >
                    <option value="">Select a reason</option>
                    {Object.entries(cancellationReasons).map(
                      ([code, label]) => (
                        <option key={code} value={code}>
                          {label}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              </>
            ) : (
              <p>
                The {detail.noShowGrace}-minute arrival grace period has
                elapsed. Confirming records a no-show and releases active
                booking capacity. The appointment and its confirmation remain on
                record.
              </p>
            )}
            <button type="button" onClick={() => setReview(null)}>
              Keep appointment
            </button>
            <button
              type="button"
              className="cancel-appointment"
              disabled={
                (review.operation === "cancel" && !reason) || !loaded || !!busy
              }
              onClick={() => void submit(review.operation, "new")}
            >
              {review.operation === "cancel"
                ? "Confirm cancellation"
                : "Confirm no-show"}
            </button>
          </fieldset>
        ) : reviewRevision === detail.revision &&
          commands["complete-service"].allowed(capabilities, detail) ? (
          <fieldset>
            <legend>Complete this service?</legend>
            <p>
              This records the service as completed and releases its active
              booking capacity.
            </p>
            <button type="button" onClick={() => setReviewRevision(null)}>
              Keep in progress
            </button>
            <button
              type="button"
              disabled={!loaded || !!busy}
              onClick={() => void submit("complete-service", "new")}
            >
              Confirm completion
            </button>
          </fieldset>
        ) : (
          operations
            .filter((operation) =>
              commands[operation].allowed(capabilities, detail),
            )
            .map((operation) => (
              <button
                key={operation}
                className={
                  operation === "cancel" ? "cancel-appointment" : undefined
                }
                disabled={!loaded || !!busy}
                onClick={() => beginReview(operation, detail.revision)}
              >
                {commands[operation].action}
              </button>
            ))
        ))
      )}
      {!pending &&
        !review &&
        detail?.status === "SCHEDULED" &&
        detail.noShowEligible === false &&
        detail.noShowGrace !== undefined &&
        mutationAuthority(capabilities) && (
          <p>
            Mark no-show becomes available after the {detail.noShowGrace}-minute
            arrival grace period ends at{" "}
            {new Intl.DateTimeFormat(undefined, {
              dateStyle: "medium",
              timeStyle: "short",
              timeZone: detail.timezone,
            }).format(detail.start + detail.noShowGrace * 60000)}{" "}
            ({detail.timezone}).
          </p>
        )}
      <p role="status" aria-live="polite">
        {busy || notice}
      </p>
    </div>
  );
}
