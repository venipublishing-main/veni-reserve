import { useEffect, useRef, useState } from "react";
import {
  commands,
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
  const locked = useRef(false),
    alive = useRef(false);
  function readPending(): Pending | null {
    const keys = Object.keys(localStorage).sort();
    for (const operation of operations) {
      const key = keys.find((key) => key.startsWith(prefix(operation)));
      if (!key) continue;
      const decision = decisionFrom(
        JSON.parse(localStorage.getItem(key) ?? "null"),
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
  const authorized = mutationAuthority(capabilities);
  async function submit(
    operation: Operation,
    mode: "new" | "lookup" | "retry",
  ) {
    if (!authorized || !loaded || locked.current) return;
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
          expected: detail.revision,
          request_key: crypto.randomUUID(),
        };
        // Store only the operation key and revision. Each concurrent tab owns
        // its own key, so uncertainty in one tab cannot overwrite another.
        try {
          localStorage.setItem(
            prefix(operation) + decision.request_key,
            JSON.stringify({
              expected: decision.expected,
              request_key: decision.request_key,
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
          }),
        },
      );
      const body = await response.json<{
        recorded?: boolean;
        revision?: number;
        error?: string;
      }>();
      if (!alive.current) return;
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
            ["revision_conflict", "invalid_state", "no_change"].includes(
              body.error ?? "",
            )) ||
            (response.status === 422 &&
              body.error === "appointment_unavailable")))
      ) {
        setNotice(
          body.error === "invalid_state"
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
      {pending ? (
        <>
          <p>
            {commands[pending.operation].label} decision for revision{" "}
            {pending.expected}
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
        (reviewRevision === detail.revision &&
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
                disabled={!loaded || !!busy}
                onClick={() =>
                  operation === "complete-service"
                    ? setReviewRevision(detail.revision)
                    : void submit(operation, "new")
                }
              >
                {commands[operation].action}
              </button>
            ))
        ))
      )}
      <p role="status" aria-live="polite">
        {busy || notice}
      </p>
    </div>
  );
}
