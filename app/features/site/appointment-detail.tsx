import {SeriesLabels,SeriesLabel} from "./appointment-series";
import { useEffect, useRef, useState } from "react";
import { AppointmentDecisions } from "./appointment-decisions";
import { useLocation } from "react-router";
import {
  actions,
  calendarReturn,
  todayReturn,
  projectDetail,
  sources,
  type Detail,
} from "../../lib/appointment-detail";
import { confirmations, states } from "../../lib/today-agenda";
import {
  workspacePath,
  type WorkspaceTenant,
} from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

type Page =
  | { kind: "ready"; detail: Detail }
  | { kind: "loading" | "unavailable" | "restricted" | "failed" | "changed" };
type Cursor = { after: number; revision: number };
export function AppointmentDetail({
  tenant,
  subject,
  id,
}: {
  tenant: WorkspaceTenant;
  subject: string;
  id: string;
}) {
  const request = useWorkspaceRequest(),
    transport = useRef(request);
  useEffect(() => {
    transport.current = request;
  }, [request]);
  const [page, setPage] = useState<Page>({ kind: "loading" }),
    [version, setVersion] = useState(0),
    [cursors, setCursors] = useState<Cursor[]>([]);
  const q = new URLSearchParams(useLocation().search),
    calendar = q.get("from") === "calendar",
    todayContext = todayReturn(q),
    origin = workspacePath(tenant.id, calendar ? "calendar" : "today");
  const back = calendar
    ? origin + "?" + new URLSearchParams({ ...calendarReturn(q), restore: "1" })
    : origin + (todayContext ? "?" + todayContext : "");
  function refresh() {
    setPage({ kind: "loading" });
    setCursors([]);
    setVersion((v) => v + 1);
  }
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const timer = window.setInterval(onVisible, 60000);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, []);
  useEffect(() => {
    let current = true;
    const cursor = cursors.at(-1),
      query = cursor
        ? "?" +
          new URLSearchParams({
            after: String(cursor.after),
            revision: String(cursor.revision),
          })
        : "";
    async function load() {
      try {
        const res = await transport.current(
          "/api/workspace/tenants/" + tenant.id + "/appointments/" + id + query,
        );
        const json = await res.json();
        if (!current) return;
        if (res.ok) setPage({ kind: "ready", detail: projectDetail(json) });
        else
          setPage({
            kind:
              res.status === 422
                ? "unavailable"
                : res.status === 403
                  ? "restricted"
                  : res.status === 409
                    ? "changed"
                    : "failed",
          });
      } catch {
        if (current) setPage({ kind: "failed" });
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [tenant.id, id, version, cursors]);
  const d = page.kind === "ready" ? page.detail : null;
  const clock = d
    ? new Intl.DateTimeFormat(tenant.locale ?? "en", {
        timeZone: d.timezone,
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZoneName: "short",
      })
    : null;
  const name = calendar ? "Calendar" : "Today";
  function returnToOrigin() {
    window.location.assign(back);
  }
  return (
    <section className="ws-detail" aria-label="Appointment detail">
      <div className="agenda-heading">
        <button onClick={returnToOrigin}>Return to {name}</button>
        <button onClick={refresh}>Refresh appointment</button>
      </div>
      {page.kind === "loading" && <p role="status">Loading appointment…</p>}
      {page.kind === "unavailable" && (
        <p role="status">Appointment unavailable for this selection.</p>
      )}
      {page.kind === "restricted" && (
        <p role="status">Appointment access is restricted.</p>
      )}
      {page.kind === "failed" && (
        <p role="alert">
          Appointment details could not be verified. Refresh to try again.
        </p>
      )}
      {page.kind === "changed" && (
        <p role="status">
          The appointment changed. Refresh to read its current revision.
        </p>
      )}
      {d && (
        <div className="detail-header">
          <p>Booking reference · {d.reference}</p>
          <h2>{d.service}</h2>
          <SeriesLabels tenant={tenant.id} items={[{id,revision:d.revision}]}>
            <SeriesLabel id={id} workspace={tenant} subject={subject} refresh={refresh}/>
          </SeriesLabels>
          <p>
            {states[d.status]} · Confirmation · {confirmations[d.confirmation]}
          </p>
        </div>
      )}
      <AppointmentDecisions
        key={subject + tenant.id + id}
        subject={subject}
        tenant={tenant.id}
        booking={id}
        capabilities={tenant.capabilities}
        detail={d}
        refresh={refresh}
      />
      {d && (
        <>
          <h3>Recorded booking terms</h3>
          <p>
            Revision {d.revision} · {sources[d.source]}
          </p>
          <dl>
            <dt>Service starts</dt>
            <dd>{clock!.format(d.start)}</dd>
            <dt>Service ends</dt>
            <dd>{clock!.format(d.end)}</dd>
            <dt>Business timezone</dt>
            <dd>{d.timezone}</dd>
            <dt>Practitioner</dt>
            <dd>{d.practitioner}</dd>
            <dt>Location</dt>
            <dd>{d.location}</dd>
            <dt>Service duration</dt>
            <dd>{d.duration} minutes</dd>
            <dt>Preparation / recovery</dt>
            <dd>
              {d.before} / {d.after} minutes
            </dd>
            {d.participant && (
              <>
                <dt>Primary participant</dt>
                <dd>{d.participant}</dd>
              </>
            )}
          </dl>
          {d.history && (
            <section aria-label="Appointment history">
              <h3>Appointment history</h3>
              <ol>
                {d.history.map((h) => (
                  <li key={h.revision}>
                    <strong>
                      {h.actions.map((a) => actions[a]).join(" · ")}
                    </strong>
                    <span>
                      Revision {h.revision} ·{" "}
                      <time dateTime={h.time}>
                        {clock!.format(new Date(h.time))}
                      </time>
                    </span>
                    {h.status && <span>Lifecycle · {states[h.status]}</span>}
                    {h.confirmation && (
                      <span>
                        Confirmation · {confirmations[h.confirmation]}
                      </span>
                    )}
                  </li>
                ))}
              </ol>
              {(cursors.length > 0 || d.more) && (
                <div className="agenda-pages">
                  <button
                    disabled={!cursors.length}
                    onClick={() => {
                      setPage({ kind: "loading" });
                      setCursors((c) => c.slice(0, -1));
                    }}
                  >
                    Previous events
                  </button>
                  <button
                    disabled={!d.more}
                    onClick={() => {
                      setPage({ kind: "loading" });
                      setCursors((c) => [
                        ...c,
                        {
                          after: d.history!.at(-1)!.revision,
                          revision: d.revision,
                        },
                      ]);
                    }}
                  >
                    Next events
                  </button>
                </div>
              )}
            </section>
          )}
        </>
      )}
    </section>
  );
}
