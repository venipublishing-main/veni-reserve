import { useEffect, useRef, useState } from "react";
import {
  confirmationAuthority,
  decisionFrom,
  mayConfirm,
  type ConfirmationDecision,
} from "../../lib/appointment-confirmation";
import type { Detail } from "../../lib/appointment-detail";
import { useWorkspaceRequest } from "./workspace-request";

export function AppointmentConfirmation({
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
  const request = useWorkspaceRequest(),
    prefix =
      "reserve.confirmation." + subject + "." + tenant + "." + booking + ".";
  const [pending, setPending] = useState<ConfirmationDecision | null>(null),
    [loaded, setLoaded] = useState(false),
    [busy, setBusy] = useState(false),
    [missing, setMissing] = useState(false),
    [notice, setNotice] = useState("");
  const locked = useRef(false),
    alive = useRef(false);
  function readPending() {
    const keys = Object.keys(localStorage)
      .filter((key) => key.startsWith(prefix))
      .sort();
    if (!keys.length) return null;
    const decision = decisionFrom(
      JSON.parse(localStorage.getItem(keys[0]) ?? "null"),
    );
    if (!decision || prefix + decision.request_key !== keys[0])
      throw Error("Invalid local decision");
    return decision;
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
        setNotice("The confirmation record is unavailable on this device.");
      }
    }
    const storage = (e: StorageEvent) => {
      if (e.key === null || e.key.startsWith(prefix)) {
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
  }, [prefix]);
  const authorized = confirmationAuthority(capabilities);
  async function submit(mode: "new" | "lookup" | "retry") {
    if (!authorized || !loaded || locked.current) return;
    locked.current = true;
    setBusy(true);
    setNotice("");
    try {
      let decision = readPending();
      if (mode === "new") {
        if (decision) {
          setPending(decision);
          return;
        }
        if (!detail || !mayConfirm(capabilities, detail)) return;
        decision = {
          expected: detail.revision,
          request_key: crypto.randomUUID(),
        };
        // Store only the operation key and revision. Each concurrent tab owns
        // its own key, so uncertainty in one tab cannot overwrite another.
        try {
          localStorage.setItem(
            prefix + decision.request_key,
            JSON.stringify(decision),
          );
        } catch {
          setNotice(
            "Unable to save a recovery key. Confirmation was not submitted.",
          );
          return;
        }
      } else if (!decision || decision.request_key !== pending?.request_key) {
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
          "/confirmation" +
          (lookup ? "/receipt" : ""),
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(decision),
        },
      );
      const body = await response.json<{
        recorded?: boolean;
        revision?: number;
        error?: string;
      }>();
      if (!alive.current) return;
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
            ? "Confirmation recorded"
            : "Confirmation receipt verified") +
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
          "Confirmation could not be applied to the reviewed revision. Read the current appointment.",
        );
      } else {
        throw Error("Unverified response");
      }
      localStorage.removeItem(prefix + decision.request_key);
      setPending(readPending());
      refresh();
    } catch {
      if (alive.current)
        setNotice(
          "Confirmation outcome unverified. Check the original receipt before continuing.",
        );
    } finally {
      locked.current = false;
      if (alive.current) setBusy(false);
    }
  }
  if (!authorized) return null;
  return (
    <div className="ws-confirmation">
      {pending ? (
        <>
          <p>Confirmation decision for revision {pending.expected}</p>
          <button disabled={busy} onClick={() => void submit("lookup")}>
            Check confirmation receipt
          </button>
          {missing && (
            <button disabled={busy} onClick={() => void submit("retry")}>
              Retry original confirmation
            </button>
          )}
        </>
      ) : (
        detail &&
        mayConfirm(capabilities, detail) && (
          <button disabled={!loaded || busy} onClick={() => void submit("new")}>
            Mark confirmed
          </button>
        )
      )}
      <p role="status" aria-live="polite">
        {busy ? "Checking confirmation…" : notice}
      </p>
    </div>
  );
}
