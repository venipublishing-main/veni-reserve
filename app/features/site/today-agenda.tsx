import { practitionerTheme } from "../booking/practitioner-colour";
import {SeriesLabel,SeriesLabels} from "./appointment-series";
import { AgendaOrder } from "./agenda-order";
import { initialOrder, isOrder, parameters, returnOrder, type Order } from "../../lib/agenda-order";
import { useLocation } from "react-router";
import { detailPath, validFilter } from "../../lib/appointment-detail";
import { useEffect, useRef, useState } from "react";
import {
  agendaSections,
  projectAgenda,
  confirmations,
  states,
  type Agenda,
  type AgendaSection,
} from "../../lib/today-agenda";
import type { WorkspaceTenant } from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

const labels = {
  agenda: "Daily agenda",
  upcoming: "Upcoming",
  attention: "Needs attention",
};
type Cursor = { boundary?: string; after: string; id: string; day: string };
type Display =
  | { kind: "ready"; page: Agenda }
  | { kind: "loading" | "restricted" | "unavailable" | "expired" };
type LocationChoice = { id: string; name: string };

export function TodayAgenda({ tenant, subject }: { tenant: WorkspaceTenant; subject: string }) {
  const request = useWorkspaceRequest();
  const transport = useRef(request);
  useEffect(() => {
    transport.current = request;
  }, [request]);
  const query = new URLSearchParams(useLocation().search);
  const stored = typeof window==="undefined" ? null : window.history.state?.reserveToday;
  const restored = stored?.tenant === tenant.id && stored.subject === subject;
  const [section, setSection] = useState<AgendaSection>(
    agendaSections.find(s=>s===(restored ? stored.section : query.get("section"))) ?? "agenda");
  const [order,setOrder] = useState<Order>(restored && isOrder(stored.order) ? stored.order : returnOrder(query));
  const [sortable,setSortable] = useState(false);
  const selected = validFilter(restored ? stored.location : query.get("location"));
  const [location, setLocation] = useState<LocationChoice | null>(selected ? {id:selected,name:"Selected location"} : null);
  useEffect(()=>{
    window.history.replaceState({...window.history.state,
      reserveToday:{tenant:tenant.id,subject,section,order,location:location?.id}},"");
  },[tenant.id,subject,section,order,location]);
  const [history, setHistory] = useState<Cursor[]>([]);
  const [version, setVersion] = useState(0);
  const [display, setDisplay] = useState<Display>({ kind: "loading" });
  const active = tenant.status === "ACTIVE";
  function restart() {
    setDisplay({ kind: "loading" });
    setHistory([]);
    setVersion((v) => v + 1);
  }
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") restart();
    };
    const timer = window.setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  useEffect(() => {
    let current = true;
    if (!active) return;
    const query = new URLSearchParams({ section });
    if (location) query.set("location", location.id);
    const cursor = history.at(-1);
    if (!cursor || cursor.boundary) for (const [k,v] of Object.entries(parameters(order))) query.set(k,v);
    if (cursor)
      for (const [key, value] of Object.entries(cursor)) query.set(key, value);
    async function load() {
      try {
        const res = await transport.current(
          "/api/workspace/tenants/" + tenant.id + "/agenda?" + query,
        );
        const value = await res.json();
        if (!current) return;
        if (res.ok) {
          const page = projectAgenda(value);
          if (page.order && page.order!==order) throw Error("Wrong order");
          setSortable(!!page.order);
          setDisplay({kind:"ready",page});
        } else if (res.status===409) setDisplay({kind:"expired"});
        else if (res.status === 422 || res.status === 403)
          setDisplay({ kind: "restricted" });
        else setDisplay({ kind: "unavailable" });
      } catch {
        if (current) setDisplay({ kind: "unavailable" });
      }
    }
    void load();
    return () => {
      current = false;
    };
  }, [tenant.id, active, tenant.timezone, section, order, location, history, version]);

  if (!active)
    return <p>Daily operations are available when this business is active.</p>;
  const page = display.kind === "ready" ? display.page : null;
  const locale = tenant.locale ?? "en";
  const clock = page
    ? new Intl.DateTimeFormat(locale, {
        timeZone: page.timezone,
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZoneName: "short",
      })
    : null;
  const date = page
    ? new Intl.DateTimeFormat(locale, {
        timeZone: page.timezone,
        weekday: "long",
        day: "numeric",
        month: "long",
        year: "numeric",
      })
    : null;
  const places = new Map<string, string>();
  if (page && location) places.set(location.id, location.name);
  for (const item of page?.items ?? [])
    places.set(item.locationId, item.location);
  return (
    <section className="ws-agenda" aria-label="Today dashboard">
      <div className="agenda-heading">
        <div>
          {page && (
            <>
              <h2>{date!.format(page.first)}</h2>
              <p>Business time · {page.timezone}</p>
            </>
          )}
        </div>
        <button onClick={restart}>Refresh agenda</button>
      </div>
      <div className="agenda-tools">
        <div role="group" aria-label="Agenda view">
          {agendaSections.map((s) => (
            <button
              key={s}
              aria-pressed={section === s}
              onClick={() => {
                setSection(s);
                restart();
              }}
            >
              {labels[s]}
            </button>
          ))}
        </div>
        <label>
          Location{" "}
          <select
            title="Filter by a location shown on this page"
            aria-label="Location"
            value={page ? (location?.id ?? "") : ""}
            onChange={(e) => {
              const id = e.target.value;
              setLocation(id ? { id, name: places.get(id)! } : null);
              restart();
            }}
          >
            <option value="">All locations</option>
            {[...places].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      {sortable && <AgendaOrder order={order} change={next=>{setOrder(next);restart();}}/>}
      {display.kind === "expired" && <p role="status">The agenda changed. Refresh to return to the first page.</p>}
      {display.kind === "loading" && <p role="status">Loading agenda…</p>}
      {display.kind === "restricted" && (
        <div role="status">
          <p>
            Agenda access is restricted. Check your practitioner assignment or
            location access.
          </p>
          {location && (
            <button
              onClick={() => {
                setLocation(null);
                restart();
              }}
            >
              Clear location filter
            </button>
          )}
        </div>
      )}
      {display.kind === "unavailable" && (
        <p role="alert">The agenda is unavailable. Refresh to try again.</p>
      )}
      {page && (
        <>
          <h3>{labels[section]}</h3>
          {!page.items.length && (
            <p role="status">
              {section === "attention"
                ? "No appointments require attention."
                : section === "upcoming"
                  ? "No upcoming appointments today."
                  : "No appointments for this day and location."}
            </p>
          )}
          <ol className="agenda-list">
            <SeriesLabels tenant={tenant.id} items={page.items}>{page.items.map((a) => (
              <li key={a.id} className="practitioner-record" style={practitionerTheme(a.staffColour)}>
                <div className="agenda-time">
                  <time dateTime={new Date(a.start).toISOString()}>
                    {a.start < page.first && date!.format(a.start) + " · "}
                    {clock!.format(a.start)}
                  </time>
                  <span>
                    to {a.end >= page.until && date!.format(a.end) + " · "}
                    {clock!.format(a.end)}
                  </span>
                </div>
                <div>
                  <strong>
                    <a href={detailPath(tenant.id,a.id,new URLSearchParams({
                      from: "today",
                      ...(section !== "agenda" ? { section } : {}),
                      ...(order !== initialOrder ? parameters(order) : {}),
                      ...(location ? { location: location.id } : {}),
                    }).toString())}>
                      {a.service}
                    </a>
                  </strong>
                  <p>
                    <span aria-hidden="true" className="practitioner-dot" /> {a.staff} · {a.location}
                  </p>
                  <SeriesLabel id={a.id}/>
                  {a.customer && <p>Customer · {a.customer}</p>}
                </div>
                <div className="agenda-state">
                  <span data-state={a.status}>{states[a.status]}</span>
                  {a.potentialNoShow && <span>Potential no-show</span>}
                  <small>Confirmation · {confirmations[a.confirmation]}</small>
                </div>
              </li>
            ))}</SeriesLabels>
          </ol>
          {(history.length > 0 || page.more) && (
            <div className="agenda-pages" aria-label="Agenda pages">
              <button
                disabled={!history.length}
                onClick={() => {
                  setDisplay({ kind: "loading" });
                  setHistory((h) => h.slice(0, -1));
                }}
              >
                Previous page
              </button>
              <button
                disabled={!page.more}
                onClick={() => {
                  const last = page.items.at(-1)!;
                  setDisplay({ kind: "loading" });
                  setHistory((h) => [
                    ...h,
                    { after: String(last.start), id: last.id, day: page.day, ...(page.boundary?{boundary:page.boundary}:{}) },
                  ]);
                }}
              >
                Next page
              </button>
            </div>
          )}
        </>
      )}
    </section>
  );
}
