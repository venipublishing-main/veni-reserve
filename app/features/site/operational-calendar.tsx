import { AgendaOrder } from "./agenda-order";
import { initialOrder, isOrder, parameters, returnOrder, type Order } from "../../lib/agenda-order";
import { practitionerTheme } from "../booking/practitioner-colour";
import { SeriesLabels,SeriesLabel } from "./appointment-series";
import { AppointmentImpacts } from "./appointment-impacts";
import {
  calendarReturn,
  detailPath,
  validFilter,
} from "../../lib/appointment-detail";
import { useLocation } from "react-router";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import {
  projectCalendar,
  shiftDay,
  type CalendarPage,
} from "../../lib/operational-calendar";
import { states, confirmations } from "../../lib/today-agenda";
import type { WorkspaceTenant } from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

type View = "Day" | "Week" | "Agenda";
type Choice = { id: string; name: string };
type Cursor = { boundary?: string; after: string; id: string; scope: string; day: string };
type Display =
  | { kind: "ready"; page: CalendarPage }
  | { kind: "loading" | "restricted" | "unavailable" | "expired" };
type Item = CalendarPage["items"][number];

const VisitPath = createContext<(id: string) => string>(() => "#");
function Visit({
  item,
  format,
}: {
  item: Item;
  format: (ms: number) => string;
}) {
  const href = useContext(VisitPath)(item.id);
  return (
    <article className="cal-visit practitioner-record" style={practitionerTheme(item.staffColour)} aria-label={item.service}>
      <small>
        {format(item.start)} – {format(item.end)}
      </small>
      <strong>
        <a href={href}>{item.service}</a>
      </strong>
      <span>
        <span aria-hidden="true" className="practitioner-dot" /> {item.staff} · {item.location}
      </span>
      {item.customer && <span>Customer · {item.customer}</span>}
      <SeriesLabel id={item.id}/>
      <span className="cal-lifecycle" data-state={item.status}>
        {states[item.status]}
      </span>
      <small>Confirmation · {confirmations[item.confirmation]}</small>
    </article>
  );
}

function CalendarDays({
  page,
  view,
  locale,
}: {
  page: CalendarPage;
  view: View;
  locale: string;
}) {
  const clock = new Intl.DateTimeFormat(locale, {
    timeZone: page.timezone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const date = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const stamp = new Intl.DateTimeFormat(locale, {
    timeZone: page.timezone,
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  });
  const now = Date.now();
  if (view === "Agenda")
    return (
      <ol className="cal-agenda">
        {page.items.map((item) => (
          <li key={item.id}>
            <Visit item={item} format={(ms) => stamp.format(ms)} />
          </li>
        ))}
      </ol>
    );
  return (
    <div className={view === "Week" ? "cal-week" : "cal-day"}>
      {page.boundaries.slice(0, -1).map((start, i) => {
        const end = page.boundaries[i + 1],
          day = shiftDay(page.day, i);
        const visits = page.items.filter(
          (a) => start < end && a.start < end && a.end > start,
        );
        const current = now >= start && now < end;
        const header = date.format(new Date(day + "T12:00:00Z"));
        if (view === "Week") {
          const entries = visits.map((item) => ({
            at: Math.max(start, item.start),
            id: item.id,
            element: <Visit item={item} format={(ms) => stamp.format(ms)} />,
          }));
          if (current)
            entries.push({
              at: now,
              id: "now",
              element: <p className="cal-now">Now · {clock.format(now)}</p>,
            });
          return (
            <section key={day} aria-label={header}>
              <h3>{header}</h3>
              {!visits.length && <p>No visits on this page.</p>}
              {entries
                .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
                .map((e) => (
                  <div key={e.id}>{e.element}</div>
                ))}
            </section>
          );
        }
        const lanes = [
          ...new Map(visits.map((a) => [a.staffId, a.staff])).entries(),
        ].sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
        if (!lanes.length)
          return current ? (
            <p className="cal-now" key={day}>
              Now · {clock.format(now)}
            </p>
          ) : null;
        const half = 1800000,
          band = (ms: number) => start + Math.floor((ms - start) / half) * half;
        const earliest = band(
          Math.min(
            ...visits.map((a) => Math.max(a.start, start)),
            current ? now : end - 1,
          ),
        );
        const latest = band(
          Math.max(
            ...visits.map((a) => Math.min(a.end, end) - 1),
            current ? now : start,
          ),
        );
        return (
          <div
            key={day}
            className="cal-lanes"
            role="region"
            aria-label="Day by practitioner"
            tabIndex={0}
          >
            <table>
              <thead>
                <tr>
                  <th scope="col">Business time</th>
                  {lanes.map(([id, name]) => (
                    <th key={id} scope="col">
                      {name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {Array.from(
                  { length: Math.floor((latest - earliest) / half) + 1 },
                  (_, j) => {
                    const at = earliest + j * half;
                    return (
                      <tr key={at}>
                        <th scope="row">
                          {clock.format(at)}
                          {current && band(now) === at && (
                            <small className="cal-now">
                              Now · {clock.format(now)}
                            </small>
                          )}
                        </th>
                        {lanes.map(([id]) => (
                          <td key={id}>
                            {visits
                              .filter(
                                (a) =>
                                  a.staffId === id &&
                                  a.start < at &&
                                  a.end > at &&
                                  at !== start,
                              )
                              .map((a) => (
                                <small className="cal-continuation" style={practitionerTheme(a.staffColour)} key={a.id}>
                                  {a.service} continues until{" "}
                                  {stamp.format(a.end)}
                                </small>
                              ))}
                            {visits
                              .filter(
                                (a) =>
                                  a.staffId === id &&
                                  band(Math.max(start, a.start)) === at,
                              )
                              .map((item) => (
                                <Visit
                                  key={item.id}
                                  item={item}
                                  format={(ms) =>
                                    ms < start || ms >= end
                                      ? stamp.format(ms)
                                      : clock.format(ms)
                                  }
                                />
                              ))}
                          </td>
                        ))}
                      </tr>
                    );
                  },
                )}
              </tbody>
            </table>
          </div>
        );
      })}
    </div>
  );
}

export function OperationalCalendar({
  tenant,
  subject,
}: {
  tenant: WorkspaceTenant;
  subject: string;
}) {
  const request = useWorkspaceRequest(),
    transport = useRef(request);
  useEffect(() => {
    transport.current = request;
  }, [request]);
  const search = useLocation().search;
  const initial = calendarReturn(new URLSearchParams(search));
  const [view, setView] = useState<View>(initial.view),
    [day, setDay] = useState(initial.day);
  const [order,setOrder] = useState<Order>(initial.view==="Agenda"?returnOrder(new URLSearchParams(search)):initialOrder);
  const [sortable,setSortable] = useState(false);
  const preferenceKey = "reserve.calendar.return." + subject + "." + tenant.id;
  const [restored, setRestored] = useState(false);
  useEffect(() => {
    let saved = window.history.state?.reserveCalendar;
    const query = new URLSearchParams(search);
    if (query.get("restore") === "1") {
      try {
        const preferences = JSON.parse(
          sessionStorage.getItem(preferenceKey) ?? "null",
        );
        if (
          preferences?.view === query.get("view") &&
          preferences.day === query.get("day")
        )
          saved = preferences;
      } catch {
        /* Browser storage is optional for filter restoration. */
      }
    }
    if (saved?.tenant === tenant.id && saved.subject === subject) {
      const context = calendarReturn(
        new URLSearchParams({
          day: String(saved.day),
          view: String(saved.view),
        }),
      );
      setView(context.view);
      setOrder(context.view==="Agenda" && isOrder(saved.order) ? saved.order : initialOrder);
      setDay(context.day);
      const place = validFilter(saved.location),
        worker = validFilter(saved.staff);
      if (place) setLocation({ id: place, name: "Selected location" });
      if (worker) setStaff({ id: worker, name: "Selected practitioner" });
    }
    setRestored(true);
  }, [tenant.id, subject, search, preferenceKey]);
  const [location, setLocation] = useState<Choice | null>(null),
    [staff, setStaff] = useState<Choice | null>(null);
  const [history, setHistory] = useState<Cursor[]>([]),
    [version, setVersion] = useState(0);
  const [display, setDisplay] = useState<Display>({ kind: "loading" });
  const details = tenant.capabilities.some(
    (c) => c === "appointments.read_all" || c === "appointments.read_own",
  );
  const active = tenant.status === "ACTIVE",
    span = view === "Day" ? 1 : 7;
  function restart() {
    setDisplay({ kind: "loading" });
    setHistory([]);
    setVersion((v) => v + 1);
  }
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === "visible") restart();
    };
    const id = window.setInterval(refresh, 60000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, []);
  useEffect(() => {
    if (!restored || !active || !details) return;
    const controller = new AbortController();
    const query = new URLSearchParams({ span: String(span) });
    if (day) query.set("day", day);
    if (location) query.set("location", location.id);
    if (staff) query.set("practitioner", staff.id);
    const cursor = history.at(-1);
    if (view==="Agenda" && (!cursor || cursor.boundary)) for(const [k,v] of Object.entries(parameters(order))) query.set(k,v);
    if (cursor) for (const [k, v] of Object.entries(cursor)) query.set(k, v);
    async function read() {
      try {
        const res = await transport.current(
          "/api/workspace/tenants/" + tenant.id + "/calendar?" + query,
          { signal: controller.signal },
        );
        const value = await res.json();
        if (controller.signal.aborted) return;
        const next = res.ok ? projectCalendar(value,span) : null;
        if (next?.order && next.order!==order) throw Error("Wrong order");
        if (next && view==="Agenda") setSortable(!!next.order);
        setDisplay(
          next
            ? { kind: "ready", page: next }
            : {
                kind:
                  res.status === 409
                    ? "expired"
                    : res.status === 403 || res.status === 422
                      ? "restricted"
                      : "unavailable",
              },
        );
      } catch {
        if (!controller.signal.aborted) setDisplay({ kind: "unavailable" });
      }
    }
    void read();
    return () => controller.abort();
  }, [
    tenant.id,
    restored,
    day,
    span,
    view,
    order,
    active,
    details,
    location,
    staff,
    history,
    version,
  ]);
  useEffect(() => {
    if (!restored || display.kind !== "ready") return;
    const preferences = {
      tenant: tenant.id,
      subject,
      view,
      day: display.page.day,
      ...(view==="Agenda"?{order}:{}),
      location: location?.id,
      staff: staff?.id,
    };
    window.history.replaceState(
      { ...window.history.state, reserveCalendar: preferences },
      "",
    );
    try {
      sessionStorage.setItem(preferenceKey, JSON.stringify(preferences));
    } catch {
      /* Navigation still retains view and date. */
    }
  }, [
    restored,
    display,
    tenant.id,
    subject,
    view,
    order,
    location,
    staff,
    preferenceKey,
  ]);
  if (!active) return <p>Calendar operations require an active business.</p>;
  if (!details)
    return (
      <p role="status">Calendar access is restricted for this selection.</p>
    );
  const page = display.kind === "ready" ? display.page : null;
  const locale = tenant.locale ?? "en";
  const date = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  const short = (d: string) => date.format(new Date(d + "T12:00:00Z"));
  function navigate(next: string) {
    setDay(next);
    restart();
  }
  function filter(
    label: string,
    chosen: Choice | null,
    set: (c: Choice | null) => void,
    options: Map<string, string>,
  ) {
    if (page && chosen && !options.has(chosen.id))
      options.set(chosen.id, chosen.name);
    return (
      <label>
        {label}
        <select
          aria-label={label}
          value={page ? (chosen?.id ?? "") : ""}
          disabled={!page}
          onChange={(e) => {
            const id = e.target.value;
            set(id ? { id, name: options.get(id)! } : null);
            restart();
          }}
        >
          <option value="">
            All {label === "Location" ? "locations" : "practitioners"}
          </option>
          {[...options].map(([id, name]) => (
            <option key={id} value={id}>
              {name}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function resetFilters() {
    setLocation(null);
    setStaff(null);
    restart();
  }
  return (
    <section className="ws-calendar" aria-label="Operational calendar">
      {tenant.capabilities.includes("appointments.read_all") && tenant.capabilities.some(c=>c==="availability.read_all" || c==="availability.manage_all") &&
        <AppointmentImpacts key={subject+"."+tenant.id} tenant={tenant.id} subject={subject} timezone={tenant.timezone??"UTC"} canUpdate={tenant.capabilities.includes("appointments.update_all")}/>}
      <div className="agenda-heading">
        <div>
          {page && (
            <>
              <h2>
                {short(page.day)}
                {span === 7 && " – " + short(shiftDay(page.day, 6))}
              </h2>
              <p>Business time · {page.timezone}</p>
            </>
          )}
        </div>
        <button onClick={restart}>Refresh calendar</button>
      </div>
      <div className="agenda-tools">
        <div role="group" aria-label="Calendar view">
          {(["Day", "Week", "Agenda"] as const).map((v) => (
            <button
              key={v}
              aria-pressed={v === view}
              onClick={() => {
                if (v!=="Agenda") setOrder(initialOrder);
                setView(v);
                restart();
              }}
            >
              {v}
            </button>
          ))}
        </div>
        <div role="group" aria-label="Calendar navigation">
          <button
            disabled={!page || shiftDay(page.day, -span) < "1900-01-01"}
            onClick={() => page && navigate(shiftDay(page.day, -span))}
          >
            Previous range
          </button>
          <button onClick={() => navigate("")}>Today</button>
          <button
            disabled={!page || shiftDay(page.day, span) > "2100-12-31"}
            onClick={() => page && navigate(shiftDay(page.day, span))}
          >
            Next range
          </button>
        </div>
        <label>
          Date
          <input
            type="date"
            min="1900-01-01"
            max="2100-12-31"
            value={day || page?.day || ""}
            onChange={(e) => {
              if (e.target.validity.valid) navigate(e.target.value);
            }}
          />
        </label>
        {filter(
          "Location",
          location,
          setLocation,
          new Map(page?.items.map((a) => [a.locationId, a.location])),
        )}
        {filter(
          "Practitioner",
          staff,
          setStaff,
          new Map(page?.items.map((a) => [a.staffId, a.staff])),
        )}
        {(staff || location) && (
          <button onClick={resetFilters}>Clear filters</button>
        )}
      </div>
      {view==="Agenda" && sortable && <AgendaOrder order={order} change={next=>{setOrder(next);restart();}}/>}
      {display.kind === "loading" && <p role="status">Loading calendar…</p>}
      {display.kind === "unavailable" && (
        <p role="alert">The calendar is unavailable. Refresh to try again.</p>
      )}
      {display.kind === "restricted" && (
        <p role="status">Calendar access is restricted for this selection.</p>
      )}
      {display.kind === "expired" && (
        <p role="status">
          The calendar context changed. Refresh to return to the first page.
        </p>
      )}
      {page && (
        <>
          {!page.items.length && (
            <p role="status">No appointments for this range and selection.</p>
          )}
          <p className="cal-context">
            Times show scheduled service. Availability is checked separately.
          </p>
          <SeriesLabels tenant={tenant.id} items={page.items}><VisitPath.Provider
            value={(id) =>
              detailPath(
                tenant.id,
                id,
                new URLSearchParams({
                  from: "calendar",
                  ...(view === "Agenda" && order !== initialOrder ? parameters(order) : {}),
                  view,
                  day: page.day,
                }).toString(),
              )
            }
          >
            <CalendarDays page={page} view={view} locale={locale} />
          </VisitPath.Provider></SeriesLabels>
          {(history.length > 0 || page.more) && (
            <div className="agenda-pages">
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
                    {
                      after: String(last.start),
                      id: last.id,
                      scope: page.scope,
                      ...(page.boundary?{boundary:page.boundary}:{}),
                      day: page.day,
                    },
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
