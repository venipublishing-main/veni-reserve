import { useCallback, useEffect, useRef, useState } from "react";
import {
  reasons,
  signed,
  states,
  type Assignment,
  type Decision,
  type Detail,
  type Receipt,
  type Row,
  type Signed,
  type State,
} from "../../lib/reception-requests";
import {
  workspacePath,
  type WorkspaceTenant,
} from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

const labels: Record<State, string> = {
  PENDING: "Pending",
  ACCEPTED: "Accepted",
  DECLINED: "Declined",
  WITHDRAWN: "Withdrawn",
  EXPIRED: "Expired",
};
const messages: Record<string, string> = {
  stale_revision: "This request has already changed. Refresh its detail.",
  request_expired: "The request has expired.",
  requirements_changed:
    "The booking form has changed. Fresh customer agreement is required.",
  terms_changed: "The commercial terms have changed.",
  assignment_changed: "The reviewed assignment has changed.",
  admission_changed: "Public request admission has changed.",
  publication_unavailable: "Publication or Account authority is unavailable.",
  public_limit:
    "The public booking limit or duplicate check prevents acceptance.",
  stale_time: "The requested time is unavailable.",
  capacity_conflict: "The requested time is unavailable.",
  request_unavailable: "This request is unavailable.",
  required_source_unavailable: "A required capacity source is unavailable.",
  request_conflict: "This operation already records a different decision.",
  access_denied: "Your permission to make this decision has changed.",
  storage: "Recovery storage is unavailable. Restore it before confirming.",
};
const time = (value: number | string, zone: string) =>
  new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  }).format(new Date(value));
function OfferTerms({ a }: { a: Assignment }) {
  return (
    <dl className="request-terms">
      <dt>Service</dt>
      <dd>{a.service_name}</dd>
      <dt>Location</dt>
      <dd>{a.location_name}</dd>
      <dt>Practitioner</dt>
      <dd>{a.staff_name}</dd>
      <dt>Requested start</dt>
      <dd>
        {time(a.start_ms, a.location_timezone)} · {a.location_timezone}
      </dd>
      <dt>Duration</dt>
      <dd>{a.duration_minutes} min</dd>
      <dt>Price</dt>
      <dd>
        {new Intl.NumberFormat(undefined, {
          style: "currency",
          currency: a.currency,
        }).format(
          a.price_minor_units /
            10 **
              (new Intl.NumberFormat(undefined, {
                style: "currency",
                currency: a.currency,
              }).resolvedOptions().maximumFractionDigits ?? 2),
        )}
      </dd>
    </dl>
  );
}
function answer(item: Detail["questions"][number], value: unknown) {
  const display = (v: unknown) =>
    typeof v === "boolean"
      ? v
        ? "Yes"
        : "No"
      : (item.rules.options?.find((o) => o.id === v)?.label ?? String(v));
  return value === undefined
    ? "No response supplied"
    : Array.isArray(value)
      ? value.map(display).join(", ")
      : display(value);
}
export function ReceptionRequests({
  tenant,
  subject,
}: {
  tenant: WorkspaceTenant;
  subject: string;
}) {
  const request = useWorkspaceRequest(),
    prefix = "reserve.request-decision." + subject + "." + tenant.id + ".";
  const mounted = useRef(true),
    lock = useRef(false);
  const [filter, setFilter] = useState<State>("PENDING"),
    [rows, setRows] = useState<Row[]>([]),
    [more, setMore] = useState(false);
  const [detail, setDetail] = useState<Detail | null>(null),
    [review, setReview] = useState<
      (Signed & { assignment: Assignment }) | null
    >(null);
  const [reason, setReason] =
      useState<keyof typeof reasons>("unavailable_time"),
    [recovery, setRecovery] = useState<Signed | null>(null);
  const [receipt, setReceipt] = useState<Receipt | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const post = useCallback(
    async <T,>(action: string, body: object) => {
      const r = await request(
        "/api/workspace/tenants/" + tenant.id + "/requests/" + action,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const value = await r.json<T & { error?: string }>();
      if (!r.ok)
        throw Object.assign(Error(value.error ?? "transport_unconfirmed"), {
          status: r.status,
        });
      return value;
    },
    [tenant.id, request],
  );
  async function perform(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      await fn();
    } catch (err) {
      if (mounted.current) {
        const code = err instanceof Error ? err.message : "";
        setNotice(
          messages[code] ??
            "Decision unavailable · " +
              (/^[a-z_]+$/.test(code)
                ? code.replaceAll("_", " ")
                : "check the recorded outcome before trying again"),
        );
      }
    } finally {
      lock.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  const queueGeneration = useRef(0);
  const canList = tenant.capabilities.includes("requests.list");
  const [reference, setReference] = useState("");
  const load = useCallback(
    async (state: State, last?: Row) => {
      if (!canList) return;
      const generation = ++queueGeneration.current;
      const data = await post<{ items: Row[]; more: boolean }>("queue", {
        filter_state: state,
        before_time: last?.submitted ?? null,
        before_id: last?.id ?? null,
      });
      if (mounted.current && generation === queueGeneration.current) {
        setRows((old) => (last ? [...old, ...data.items] : data.items));
        setMore(data.more);
      }
    },
    [post, canList],
  );
  function recoverLocal() {
    const key = Object.keys(localStorage)
      .sort()
      .find((k) => k.startsWith(prefix));
    if (!key) {
      setRecovery(null);
      return;
    }
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!signed(data) || key !== prefix + data.operation)
      throw Error("storage");
    setRecovery(data);
  }
  useEffect(() => {
    mounted.current = true;
    let current = true;
    try {
      recoverLocal();
    } catch {
      setNotice(messages.storage);
    }
    void load("PENDING").catch(() => {
      if (current) setNotice("The request queue could not be loaded.");
    });
    return () => {
      current = false;
      mounted.current = false;
    };
    // The parent remounts this workspace when the subject, tenant or capabilities change.
  }, [prefix, load]);
  async function open(id: string) {
    setReview(null);
    const d = await post<Detail>("detail", { request_id: id });
    if (mounted.current) setDetail(d);
  }
  async function propose(which: Decision["decision"]) {
    if (!detail) return;
    setReview(null);
    const d: Decision = {
      request_id: detail.id,
      expected: 1,
      decision: which,
      reason: which === "DECLINED" ? reason : null,
      operation: crypto.randomUUID(),
    };
    const offer = await post<{ review: string; assignment: Assignment }>(
      "review",
      d,
    );
    if (mounted.current)
      setReview({ ...d, review: offer.review, assignment: offer.assignment });
  }
  async function reconcile(d: Signed, action: "commit" | "receipt") {
    let found: Receipt | { recorded: false };
    try {
      found = await post<Receipt | { recorded: false }>(action, d);
    } catch (e) {
      if (
        action === "commit" &&
        mounted.current &&
        e instanceof Error &&
        "status" in e &&
        e.status === 409
      ) {
        // The authoritative transaction has rejected the write. Preserve the key on any uncertain transport result.
        const known = await post<Receipt | { recorded: false }>("receipt", d);
        if (known.recorded) {
          await reconcile(d, "receipt");
          return;
        }
        localStorage.removeItem(prefix + d.operation);
        recoverLocal();
        await open(d.request_id);
        await load(filter);
      }
      throw e;
    }
    if (!mounted.current) return;
    if (!found.recorded) {
      setNotice(
        "No decision has been recorded for this operation. You may retry the original decision.",
      );
      return;
    }
    localStorage.removeItem(prefix + d.operation);
    recoverLocal();
    setReceipt(found);
    setReview(null);
    await open(d.request_id);
    await load(filter);
  }
  async function confirm() {
    if (!review) return;
    const { assignment: _, ...d } = review;
    void _;
    try {
      localStorage.setItem(prefix + d.operation, JSON.stringify(d));
    } catch {
      throw Error("storage");
    }
    setRecovery(d);
    setReview(null);
    await reconcile(d, "commit");
  }
  const canRead = tenant.capabilities.includes("requests.read");
  return (
    <section
      className="reception-requests"
      aria-label="Reception request queue"
    >
      {notice && <p role="status">{notice}</p>}
      {recovery && (
        <section aria-label="Decision recovery">
          <h2>Recover decision</h2>
          <p>Request {recovery.request_id}</p>
          <button
            disabled={busy}
            onClick={() => void perform(() => reconcile(recovery, "receipt"))}
          >
            Check recorded decision
          </button>
          <button
            disabled={busy}
            onClick={() => void perform(() => reconcile(recovery, "commit"))}
          >
            Retry original decision
          </button>
        </section>
      )}
      {receipt && (
        <p role="status">
          Decision recorded · {labels[receipt.decision]} {receipt.reference}
        </p>
      )}
      {canList ? (
        <>
          <label>
            Request status{" "}
            <select
              disabled={busy}
              value={filter}
              onChange={(e) => {
                const state = e.target.value as State;
                setFilter(state);
                setRows([]);
                setDetail(null);
                setReview(null);
                void perform(() => load(state));
              }}
            >
              {states.map((s) => (
                <option key={s} value={s}>
                  {labels[s]}
                </option>
              ))}
            </select>
          </label>
          <button
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await load(filter);
                if (detail) await open(detail.id);
              })
            }
          >
            Refresh requests
          </button>
          <p>
            {rows.length}
            {more ? "+" : ""} {labels[filter].toLowerCase()}{" "}
            {rows.length === 1 && !more ? "request" : "requests"}
          </p>
          <ul className="request-list">
            {rows.map((r) => (
              <li key={r.id}>
                <strong>
                  {r.service} · {r.participant}
                </strong>
                <span>
                  {time(r.start_ms, r.zone)} · {r.zone}
                </span>
                <span>
                  {r.location} · {r.practitioner}
                </span>
                <small>
                  {r.id} · {labels[r.state]} · Revision {r.revision}
                  <br />
                  Submitted {time(r.submitted, r.zone)} · Expires{" "}
                  {time(r.expires, r.zone)}
                </small>
                {canRead && (
                  <button
                    disabled={busy}
                    onClick={() => void perform(() => open(r.id))}
                  >
                    Open request
                  </button>
                )}
              </li>
            ))}
          </ul>
          {more && (
            <button
              disabled={busy}
              onClick={() => void perform(() => load(filter, rows.at(-1)))}
            >
              Load more requests
            </button>
          )}
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void perform(() => open(reference.trim()));
          }}
        >
          <label>
            Request reference{" "}
            <input
              required
              value={reference}
              maxLength={36}
              onChange={(e) => setReference(e.target.value)}
            />
          </label>
          <button disabled={busy} type="submit">
            Open request
          </button>
        </form>
      )}
      {detail && (
        <section aria-label="Request detail">
          <h2>Request detail</h2>
          <p>
            {detail.id} · {labels[detail.state]} · Revision {detail.revision}
          </p>
          <OfferTerms a={detail.assignment} />
          <p>Respondent and primary participant · {detail.participant}</p>
          <p>
            Email possession checked at intake
            {detail.verified_email ? " · " + detail.verified_email : ""}. Legal
            identity was not verified.
          </p>
          <p>
            Submitted{" "}
            {time(detail.submitted, detail.assignment.location_timezone)} ·
            Expires {time(detail.expires, detail.assignment.location_timezone)}
          </p>
          {detail.questions.map((item) => (
            <p key={item.id}>
              <strong>{item.wording}</strong> · Revision {item.revision}
              <br />
              {answer(
                item,
                detail.responses["item_" + item.id + "_" + item.revision],
              )}
            </p>
          ))}
          {detail.appointment && (
            <a
              href={workspacePath(
                tenant.id,
                "appointments/" + detail.appointment,
              )}
            >
              Open resulting appointment
            </a>
          )}
          {!recovery && detail.can_accept && (
            <button
              disabled={busy}
              onClick={() => void perform(() => propose("ACCEPTED"))}
            >
              Review acceptance
            </button>
          )}
          {!recovery && detail.can_decline && (
            <div>
              <label>
                Decline reason{" "}
                <select
                  value={reason}
                  disabled={busy}
                  onChange={(e) => {
                    setReason(e.target.value as keyof typeof reasons);
                    setReview(null);
                  }}
                >
                  {Object.entries(reasons).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              <button
                disabled={busy}
                onClick={() => void perform(() => propose("DECLINED"))}
              >
                Review decline
              </button>
            </div>
          )}
        </section>
      )}
      {review && !recovery && (
        <section aria-label="Reviewed decision">
          <h2>
            {review.decision === "ACCEPTED"
              ? "Accept booking request"
              : "Decline booking request"}
          </h2>
          <p>
            Request {review.request_id} · Revision {review.expected}
          </p>
          <OfferTerms a={review.assignment} />
          <p>
            {review.reason
              ? reasons[review.reason]
              : "The requested time is currently available. Publication, admission, booking terms and the original responses passed review. Confirm to create the appointment."}
          </p>
          <button disabled={busy} onClick={() => void perform(confirm)}>
            {review.decision === "ACCEPTED"
              ? "Confirm acceptance"
              : "Confirm decline"}
          </button>
          <button disabled={busy} onClick={() => setReview(null)}>
            Discard review
          </button>
        </section>
      )}
    </section>
  );
}
