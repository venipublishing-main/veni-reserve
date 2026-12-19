import {
  createContext,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  childRequest,
  seriesErrors,
  type SeriesPlan,
} from "../../lib/appointment-series";
import {
  workspacePath,
  tenantIdPattern,
  type WorkspaceTenant,
} from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

type Tag = { position: number; exception: boolean };
const Tags = createContext<Record<string, Tag>>({});
function useSeriesTransport(tenant: string) {
  const request = useWorkspaceRequest();
  return async function post<T>(path: string, body: object) {
    const response = await request(
      "/api/workspace/tenants/" + tenant + "/" + path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    const result = await response.json<{ error?: string }>();
    if (!response.ok) throw Error(result.error);
    return result as T;
  };
}

export function SeriesLabels({
  tenant,
  items,
  children,
}: {
  tenant: string;
  items: { id: string; revision: number }[];
  children: ReactNode;
}) {
  const request = useWorkspaceRequest();
  const identity = items.map((i) => i.id + "." + i.revision).join(",");
  const [tags, setTags] = useState<Record<string, Tag>>({});
  useEffect(() => {
    let live = true;
    setTags({});
    if (identity)
      void request("/api/workspace/tenants/" + tenant + "/series", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "tags",
          input: identity.split(",").map((i) => i.split(".")[0]),
        }),
      })
        .then(async (r) => {
          if (r.ok) {
            const values = await r.json<Record<string, Tag>>();
            if (live && values) setTags(values);
          }
        })
        .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [request, tenant, identity]);
  return <Tags.Provider value={tags}>{children}</Tags.Provider>;
}
export function SeriesLabel({
  id,
  workspace,
  subject,
  refresh,
}: {
  id: string;
  workspace?: WorkspaceTenant;
  subject?: string;
  refresh?: () => void;
}) {
  const tag = useContext(Tags)[id];
  if (!tag) return null;
  return (
    <>
      <small>
        Weekly series · Visit {tag.position}
        {tag.exception ? " · Exception" : ""}
      </small>
      {workspace &&
        subject &&
        workspace.capabilities.includes("appointments.read_all") &&
        workspace.capabilities.some((c) =>
          ["appointments.cancel_all", "appointments.update_all"].includes(c),
        ) && (
          <SeriesEditor
            tenant={workspace}
            subject={subject}
            booking={id}
            refresh={refresh}
          />
        )}
    </>
  );
}

const prefix = (tenant: string, subject: string) =>
  "vr.series." + subject + "." + tenant + ".";
export function SeriesRecovery({
  tenant,
  subject,
}: {
  tenant: string;
  subject: string;
}) {
  const [reference, setReference] = useState("");
  const [saved, setSaved] = useState<string[]>([]);
  useEffect(() => {
    const key = prefix(tenant, subject);
    setSaved(
      Object.keys(localStorage)
        .filter((k) => k.startsWith(key))
        .map((k) => k.slice(key.length))
        .filter((k) => tenantIdPattern.test(k)),
    );
  }, [tenant, subject]);
  return (
    <>
      <details className="ws-series">
        <summary>Recover a series by reference</summary>
        <label>
          Full operation reference
          <input
            value={reference}
            autoComplete="off"
            onChange={(e) => setReference(e.target.value.trim())}
          />
        </label>
        <button
          type="button"
          disabled={!tenantIdPattern.test(reference)}
          onClick={() => {
            setSaved((keys) => [
              reference,
              ...keys.filter((k) => k !== reference),
            ]);
            setReference("");
          }}
        >
          Find operation
        </button>
      </details>
      {saved.map((key) => (
        <SeriesOperation
          key={key}
          tenant={tenant}
          subject={subject}
          original={key}
          onClose={() => setSaved((old) => old.filter((k) => k !== key))}
        />
      ))}
    </>
  );
}
function SeriesOperation({
  tenant,
  subject,
  initial,
  original,
  onClose,
}: {
  tenant: string;
  subject: string;
  initial?: SeriesPlan;
  original: string;
  onClose: () => void;
}) {
  const post = useSeriesTransport(tenant);
  const [plan, setPlan] = useState(initial);
  const [end, setEnd] = useState(false);
  const [ack, setAck] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const lock = useRef(false);
  const storageKey = prefix(tenant, subject) + original;
  const recover = async () => {
    const next = await post<SeriesPlan>("series", {
      action: "recover",
      key: original,
    });
    setPlan(next);
    return next;
  };
  async function perform(mode: "check" | "submit" | "stop") {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      if (mode === "check") {
        await recover();
        return;
      }
      if (mode === "stop") {
        const latest = await recover();
        if (!latest.accepted || !end) throw Error("unconfirmed");
        for (const item of latest.items) {
          if (item.appointment || item.stopped || item.conflict) continue;
          const next = childRequest(latest.kind, item);
          const result = await post<{ recorded?: boolean }>(
            next.receipt,
            next.body,
          );
          if (result.recorded !== false) {
            const verified = await recover();
            if (
              !verified.items.some((v) => v.key === item.key && v.appointment)
            )
              throw Error("unknown");
          }
        }
        setPlan(
          await post<SeriesPlan>("series", {
            action: "stop",
            key: original,
            input: { confirm: true },
          }),
        );
        return;
      }
      const uncertain = localStorage.getItem(storageKey);
      if (!uncertain) localStorage.setItem(storageKey, "pending");
      const current = await post<SeriesPlan>("series", {
        action: "accept",
        key: original,
        input: { acknowledge: ack },
      });
      setPlan(current);
      for (const item of current.items) {
        if (item.appointment || item.stopped || item.conflict) continue;
        const next = childRequest(current.kind, item);
        // On recovery always settle the original key before another dispatch.
        if (plan?.accepted || uncertain === item.key) {
          const prior = await post<{ recorded?: boolean }>(
            next.receipt,
            next.body,
          );
          if (prior.recorded !== false) {
            const verified = await recover();
            if (
              !verified.items.some((v) => v.key === item.key && v.appointment)
            )
              throw Error("unknown");
            continue;
          }
          // The original negative receipt retires outstanding dispatches for five seconds.
          await new Promise((resolve) => setTimeout(resolve, 550));
        }
        localStorage.setItem(storageKey, item.key!);
        await post(next.path, next.body);
        await recover();
      }
      await recover();
    } catch (error) {
      setAck(false);
      setEnd(false);
      setMessage(
        mode === "stop"
          ? "Stop unconfirmed. Check saved results before trying again."
          : (seriesErrors[(error as Error).message] ??
              "Series paused. Check saved results before retrying. Completed visits remain booked."),
      );
      await recover().catch(() => undefined);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const remaining =
    plan?.items.filter((i) => !i.conflict && !i.appointment && !i.stopped)
      .length ?? 0;
  const done = plan?.accepted && !remaining;
  return (
    <section className="ws-series" aria-label="Series review">
      <h3>
        {plan
          ? {
              create: "Weekly appointments",
              cancel: "Cancel appointments",
              move: "Reschedule appointments",
            }[plan.kind]
          : "Unfinished series operation"}
      </h3>
      <p>
        Operation <code>{original}</code> {plan && " · " + plan.timezone}
      </p>
      {plan && (
        <ol>
          {plan.items.map((item, i) => {
            const stamp = (ms: number) =>
              new Intl.DateTimeFormat("en-GB", {
                timeZone: plan.timezone,
                dateStyle: "medium",
                timeStyle: "short",
              }).format(ms);
            return (
              <li key={i}>
                <strong>
                  Visit {item.position} ·{" "}
                  {item.customer ?? "Customer restricted"}
                </strong>
                <div>
                  {[item.service, item.practitioner, item.location]
                    .filter(Boolean)
                    .join(" · ")}
                </div>
                {item.original && <div>Original · {stamp(item.original)}</div>}
                {plan.kind !== "cancel" && (
                  <div>
                    Proposed · {item.proposed ? stamp(item.proposed) : item.day}
                  </div>
                )}
                {item.decision && <>{item.decision.minutes} min · </>}
                {item.conflict ? (
                  (seriesErrors[item.conflict] ??
                  "Unavailable · " + item.conflict)
                ) : item.appointment ? (
                  <a
                    href={workspacePath(
                      tenant,
                      "appointments/" + item.appointment,
                    )}
                  >
                    Saved · Open appointment
                  </a>
                ) : item.stopped ? (
                  "Stopped"
                ) : plan.accepted ? (
                  "Pending · availability must be rechecked"
                ) : (
                  "Available"
                )}
              </li>
            );
          })}
        </ol>
      )}
      {message && <p role="alert">{message}</p>}
      {done && (
        <p role="status">
          {plan?.items.some((i) => i.stopped)
            ? "Remainder stopped. Saved appointments are unchanged."
            : "All selected changes saved."}
        </p>
      )}
      {remaining > 0 && (
        <>
          <label>
            <input
              type="checkbox"
              checked={ack}
              disabled={busy}
              onChange={(e) => {
                setAck(e.target.checked);
                setEnd(false);
              }}
            />{" "}
            Apply only the available visits. Each saves separately. A conflict
            or interruption may leave a partial series.
          </label>
          <button
            disabled={busy || !ack || end}
            onClick={() => void perform("submit")}
          >
            Apply {remaining} {remaining === 1 ? "visit" : "visits"}
          </button>
        </>
      )}
      {plan?.accepted && remaining > 0 && (
        <fieldset>
          <legend>End the unfinished operation</legend>
          <p>
            If a review expired, availability changed or a revision is stale,
            stop the remainder before starting another review. This does not
            cancel saved appointments.
          </p>
          <label>
            <input
              type="checkbox"
              checked={end}
              disabled={busy}
              onChange={(e) => {
                setEnd(e.target.checked);
                setAck(false);
              }}
            />{" "}
            Stop all unsaved changes permanently
          </label>
          <button
            type="button"
            disabled={busy || !end}
            onClick={() => void perform("stop")}
          >
            Stop remainder
          </button>
        </fieldset>
      )}
      {(!plan || plan.accepted) && (
        <button disabled={busy} onClick={() => void perform("check")}>
          Check saved results
        </button>
      )}
      {plan && (
        <button
          disabled={busy}
          onClick={() => {
            if (done) localStorage.removeItem(storageKey);
            onClose();
          }}
        >
          {plan.accepted && !done ? "Keep for recovery" : "Close review"}
        </button>
      )}
    </section>
  );
}

export function SeriesEditor({
  tenant,
  subject,
  selection,
  booking,
  refresh,
}: {
  tenant: WorkspaceTenant;
  subject: string;
  selection?: Record<string, string>;
  booking?: string;
  refresh?: () => void;
}) {
  const post = useSeriesTransport(tenant.id);
  const [plan, setPlan] = useState<SeriesPlan>();
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  const move =
    tenant.capabilities.includes("appointments.update_all") &&
    tenant.capabilities.some(
      (c) => c === "availability.read_all" || c === "availability.manage_all",
    );
  const [mode, setMode] = useState(
    !booking ? "create" : move ? "move" : "cancel",
  );
  if (
    !tenant.timezone ||
    (booking &&
      !move &&
      !tenant.capabilities.includes("appointments.cancel_all"))
  )
    return null;
  return (
    <details className="ws-series">
      <summary>{booking ? "Change recurring visits" : "Repeat weekly"}</summary>
      {plan ? (
        <SeriesOperation
          initial={plan}
          tenant={tenant.id}
          subject={subject}
          original={plan.key}
          onClose={() => {
            setPlan(undefined);
            refresh?.();
          }}
        />
      ) : (
        <form
          data-series-preview=""
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const input = {
              timezone: tenant.timezone,
              ...(booking
                ? {
                    booking,
                    kind: mode === "move" ? "move" : "cancel",
                    scope: mode === "remaining" ? "remaining" : "future",
                    ...(mode === "move"
                      ? {
                          shift: Number(data.get("shift")),
                          time: data.get("time"),
                        }
                      : {}),
                  }
                : {
                    kind: "create",
                    ...selection,
                    first: data.get("first"),
                    last: data.get("last"),
                    time: data.get("time"),
                    weeks: Number(data.get("weeks")),
                    weekdays: data.getAll("weekday").map(Number),
                  }),
            };
            setBusy(true);
            setMessage("");
            try {
              setPlan(
                await post<SeriesPlan>("series", {
                  action: "preview",
                  key: crypto.randomUUID(),
                  input,
                }),
              );
            } catch (error) {
              setMessage(
                seriesErrors[(error as Error).message] ??
                  "Check the dates, weekdays and access, then preview again.",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          <p>
            Business time · {tenant.timezone}. Up to eight visits per series.
          </p>
          {booking ? (
            <>
              <p>
                For one visit use the appointment actions below. Completed and
                past appointments are preserved.
              </p>
              <label>
                Series action
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  {move && (
                    <option value="move">
                      Reschedule this and future visits
                    </option>
                  )}
                  {tenant.capabilities.includes("appointments.cancel_all") && (
                    <>
                      <option value="cancel">
                        Cancel this and future visits
                      </option>
                      <option value="remaining">
                        Cancel all remaining visits
                      </option>
                    </>
                  )}
                </select>
              </label>
              {mode === "move" ? (
                <label>
                  Shift by days
                  <input
                    name="shift"
                    type="number"
                    min="-6"
                    max="6"
                    defaultValue="0"
                    required
                  />
                </label>
              ) : (
                <p>Cancellation reason · Business request</p>
              )}
            </>
          ) : (
            <>
              <label>
                First date
                <input type="date" name="first" required />
              </label>
              <label>
                Through date (inclusive)
                <input type="date" name="last" required />
              </label>
              <label>
                Every (weeks)
                <input
                  name="weeks"
                  type="number"
                  defaultValue="1"
                  min="1"
                  max="12"
                  required
                />
              </label>
              <fieldset>
                <legend>Weekdays · weeks begin on Monday</legend>
                {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map(
                  (d, i) => (
                    <label key={d}>
                      <input type="checkbox" name="weekday" value={i + 1} />
                      {d}
                    </label>
                  ),
                )}
              </fieldset>
            </>
          )}
          {["create", "move"].includes(mode) && (
            <label>
              Local start time
              <input name="time" type="time" required />
            </label>
          )}
          <button type="submit" disabled={busy}>
            Preview visits
          </button>
          {message && <p role="alert">{message}</p>}
        </form>
      )}
    </details>
  );
}
