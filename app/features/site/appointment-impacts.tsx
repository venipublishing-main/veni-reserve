import { detailPath } from "../../lib/appointment-detail";
import { useEffect, useRef, useState } from "react";
import { useWorkspaceRequest } from "./workspace-request";

type Impact = {
  id: string;
  start: number;
  revision: number;
  reason: string;
  basis: string;
  service: string;
  staff: string;
  location: string;
  status: string;
  version: number;
  disposition: string | null;
};
type Cursor = { start: number; id: string };
type Decision = {
  visit: string;
  expected: number;
  basis: string;
  disposition: string;
  operation: string;
};
const reasons: Record<string, string> = {
  absence_or_closure: "Absence or location closure",
  working_hours: "Outside current working hours",
  schedule_unavailable: "Schedule unavailable",
  resolved: "Resolved",
};
const dispositions: Record<string, string> = {
  needs_contact: "Needs contact",
  contacted: "Contacted",
  awaiting_reply: "Awaiting reply",
};

export function AppointmentImpacts({
  tenant,
  subject,
  timezone,
  canUpdate,
}: {
  tenant: string;
  subject: string;
  timezone: string;
  canUpdate: boolean;
}) {
  const request = useWorkspaceRequest(),
    prefix = "/api/workspace/tenants/" + tenant + "/practice/";
  const key = "reserve.impact." + subject + "." + tenant;
  const [items, setItems] = useState<Impact[]>([]),
    [next, setNext] = useState<Cursor | null>(null);
  const [history, setHistory] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const [position, setPosition] = useState<Cursor | null>(null);
  const lock = useRef(false);
  const [pending, setPending] = useState<Decision | null>(null);
  useEffect(() => {
    try {
      setPending(JSON.parse(sessionStorage.getItem(key) ?? "null"));
    } catch {
      setNotice("This browser could not read the follow-up recovery record.");
    }
  }, [key]);
  async function call(name: string, body: object) {
    const response = await request(prefix + name, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!response.ok)
      throw Error(
        response.status === 409
          ? "Review changed. Reload the current appointments."
          : response.status === 401
            ? "Sign in again to check the original decision."
            : response.status === 403
              ? "Access to this review has changed."
              : "The result is unconfirmed. Check the original decision.",
      );
    return response.json();
  }
  async function page(cursor: Cursor | null, tracked: boolean) {
    const result = (await call("impacts", {
      after_start: cursor?.start ?? null,
      after_id: cursor?.id ?? null,
      followups: tracked,
    })) as { items: Impact[]; next: Cursor | null };
    setItems(result.items);
    setNext(result.next);
    setPosition(cursor);
    setHistory(tracked);
    setNotice(
      result.items.length
        ? ""
        : result.next
          ? "No affected visits in this batch. Continue reviewing."
          : "No affected visits in this batch. Review complete.",
    );
  }
  async function act(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      await fn();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Review unavailable.");
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  async function record(d: Decision) {
    sessionStorage.setItem(key, JSON.stringify(d));
    setPending(d);
    const res = await request(prefix + "followup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(d),
    });
    if (res.status === 409) {
      sessionStorage.removeItem(key);
      setPending(null);
      await page(position, history);
      setNotice(
        "Another decision or schedule change was recorded. Review the current visit.",
      );
      return;
    }
    if (!res.ok)
      throw Error(
        "Follow-up unconfirmed. When the workspace is available, check the original decision.",
      );
    const receipt = (await res.json()) as { version: number };
    if (receipt.version !== d.expected + 1)
      throw Error("Follow-up unconfirmed. Check the original decision.");
    sessionStorage.removeItem(key);
    setPending(null);
    await page(position, history);
    setNotice("Follow-up recorded.");
  }
  return (
    <details>
      <summary>Appointments affected by schedule changes</summary>
      <p>
        Review future visits in batches. Open the appointment for authorized
        customer details, rescheduling or cancellation.
      </p>
      <fieldset disabled={busy}>
        <button type="button" onClick={() => void act(() => page(null, false))}>
          Review future appointments
        </button>{" "}
        <button type="button" onClick={() => void act(() => page(null, true))}>
          Review tracked follow-ups
        </button>
        {pending && (
          <button type="button" onClick={() => void act(() => record(pending))}>
            Check original follow-up
          </button>
        )}
        <ul>
          {items.map((a) => (
            <li key={a.id}>
              <a href={detailPath(tenant, a.id, "from=calendar")}>
                {a.service}
              </a>
              {" · "}
              {new Intl.DateTimeFormat(undefined, {
                timeZone: timezone,
                dateStyle: "medium",
                timeStyle: "short",
              }).format(a.start)}
              {" · "}
              {a.staff} · {a.location} · {a.status} · {reasons[a.reason]}
              {a.disposition && " · " + dispositions[a.disposition]}
              {canUpdate && !pending && a.reason !== "resolved" && (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    const disposition = String(
                      new FormData(e.currentTarget).get("disposition"),
                    );
                    void act(() =>
                      record({
                        visit: a.id,
                        expected: a.version,
                        basis: a.basis,
                        disposition,
                        operation: crypto.randomUUID(),
                      }),
                    );
                  }}
                >
                  <label>
                    Contact outcome{" "}
                    <select
                      name="disposition"
                      defaultValue={a.disposition ?? "needs_contact"}
                    >
                      {Object.entries(dispositions).map(([v, label]) => (
                        <option key={v} value={v}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>{" "}
                  <button>Record follow-up</button>
                </form>
              )}
            </li>
          ))}
        </ul>
        {next && (
          <button
            type="button"
            onClick={() => void act(() => page(next, history))}
          >
            Review next batch
          </button>
        )}
      </fieldset>
      <p role="status">{notice}</p>
    </details>
  );
}
