import { PracticeForm } from "./practice-form";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { staffList, type StaffList } from "../../lib/staff";
import { serviceList, type ServiceList } from "../../lib/services";
import { locationList, type LocationList } from "../../lib/locations";
import { useWorkspaceRequest } from "./workspace-request";

type Call = <T>(operation: string, payload: object) => Promise<T>;
type Period = { opens: number; closes: number };
type Week = { week: Period[][]; revision: number; timezone: string };
type Dated = {
  exception_id: string;
  revision: number;
  staff_id: string | null;
  location_id: string | null;
  local_date: string;
  timezone: string;
  start: number;
  end: number;
};
type Day = { exclusions: Dated[]; extra_periods: Dated[] };
type Sources = {
  grid: number | null;
  external: boolean | null;
  hours: boolean | null;
  capacity: boolean | null;
  resources: boolean | null;
  attendance: boolean;
  revision: number;
};
const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
const field = "block w-full rounded border border-slate-400 bg-white p-2";
const button =
  "rounded border border-slate-500 bg-white px-3 py-2 disabled:opacity-50";
const time = (minute: number) =>
  [Math.floor(minute / 60), minute % 60]
    .map((v) => String(v).padStart(2, "0"))
    .join(":");
function minute(text: string) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/.test(text))
    throw Error("Use 24-hour times, for example 08:30.");
  const [hour, min] = text.split(":").map(Number);
  return hour * 60 + min;
}
export function parseWorkingDay(text: string): Period[] {
  if (!text.trim()) return [];
  let end = -1;
  return text.split(",").map((pair) => {
    const parts = pair.trim().split(/\s*[-–]\s*/);
    if (parts.length !== 2)
      throw Error("Enter an opening and closing time for each interval.");
    const opens = minute(parts[0]),
      closes = minute(parts[1]);
    if (opens <= end || closes <= opens)
      throw Error(
        "Use separate, ordered daytime intervals. Combine touching intervals.",
      );
    end = closes;
    return { opens, closes };
  });
}

function Panel({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="my-4 grid gap-3 rounded border p-4">
      <h3 className="font-semibold">{title}</h3>
      {children}
    </section>
  );
}
export function PracticeConfiguration({ tenant }: { tenant: string }) {
  const request = useWorkspaceRequest();
  const base = "/api/workspace/tenants/" + tenant + "/";
  const [catalogue, setCatalogue] = useState<{
    staff: StaffList["staff"];
    locations: LocationList["locations"];
    services: ServiceList["services"];
  }>();
  const [staff, setStaff] = useState(""),
    [location, setLocation] = useState(""),
    [service, setService] = useState("");
  const [loadError, setLoadError] = useState(""),
    [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let current = true;
    async function load() {
      const values = await Promise.all(
        ["staff", "locations", "services"].map(async (path) => {
          const res = await request(base + path);
          if (!res.ok)
            throw Error(
              "Practice lists could not be loaded. Check your access and retry.",
            );
          return res.json();
        }),
      );
      if (
        !staffList(values[0]) ||
        !locationList(values[1]) ||
        !serviceList(values[2])
      )
        throw Error("Practice lists could not be verified.");
      if (current) {
        setCatalogue({
          staff: values[0].staff,
          locations: values[1].locations,
          services: values[2].services,
        });
        setLoadError("");
      }
    }
    void load().catch((e: Error) => {
      if (current) setLoadError(e.message);
    });
    return () => {
      current = false;
    };
  }, [request, base, refresh]);
  const call: Call = async (op, body) => {
    const res = await request(base + "practice/" + op, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      if (res.status === 409)
        throw Error(
          "The saved revision changed. Load it again before editing.",
        );
      if (res.status === 403)
        throw Error("Your permission to manage this practice is unavailable.");
      if (res.status === 422)
        throw Error("Check the selected practice records, times and settings.");
      throw Error(
        "The result could not be confirmed. Reload the saved settings before retrying.",
      );
    }
    return res.json();
  };
  return (
    <section aria-label="Practice scheduling" className="my-6">
      <h2 className="text-xl font-semibold">Practice scheduling</h2>
      <p>
        Staff-only booking is qualified for one active location, up to five active
        practitioners and two named reception operators. Select a practitioner for
        each appointment.
      </p>
      {catalogue && (catalogue.locations.filter((l) => l.status === "ACTIVE").length > 1 ||
        catalogue.staff.filter((s) => s.status === "ACTIVE").length > 5) && (
        <p role="status">
          This business exceeds the qualified staff-only booking limits.
          Review its active locations and practitioners before opening reception.
        </p>
      )}
      <BookingDefaults call={call} />
      <Panel title="Choose practice records">
        {loadError && <p role="alert">{loadError}</p>}
        <button
          type="button"
          className={button}
          onClick={() => setRefresh((v) => v + 1)}
        >
          Reload practice lists
        </button>
        <label>
          Practitioner
          <select
            className={field}
            value={staff}
            onChange={(e) => setStaff(e.target.value)}
          >
            <option value="">Select practitioner</option>
            {catalogue?.staff
              .filter((s) => s.status === "ACTIVE")
              .map((s) => (
                <option key={s.staff_id} value={s.staff_id}>
                  {s.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Location
          <select
            className={field}
            value={location}
            onChange={(e) => setLocation(e.target.value)}
          >
            <option value="">Select location</option>
            {catalogue?.locations
              .filter((l) => l.status === "ACTIVE")
              .map((l) => (
                <option key={l.location_id} value={l.location_id}>
                  {l.name}
                </option>
              ))}
          </select>
        </label>
        <label>
          Service
          <select
            className={field}
            value={service}
            onChange={(e) => setService(e.target.value)}
          >
            <option value="">Select service</option>
            {catalogue?.services
              .filter((s) => s.status === "ACTIVE")
              .map((s) => (
                <option key={s.service_id} value={s.service_id}>
                  {s.name}
                </option>
              ))}
          </select>
        </label>
      </Panel>
      {catalogue?.services.some(
        (s) =>
          s.service_id === service && !s.online_bookable && !s.public_visible,
      ) && <PracticeForm key={service} service={service} call={call} />}
      {staff && <WorkingWeek key={staff} call={call} staff={staff} />}
      {staff && location && (
        <Exceptions
          key={staff + location}
          call={call}
          staff={staff}
          location={location}
        />
      )}
      {staff && location && service && (
        <SourceSettings
          key={staff + location + service}
          call={call}
          staff={staff}
          location={location}
          service={service}
        />
      )}
    </section>
  );
}
function useAction() {
  const lock = useRef(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState("");
  async function run(action: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage("");
    try {
      setMessage(await action());
    } catch (e) {
      setMessage(
        e instanceof Error
          ? e.message
          : "The operation could not be confirmed.",
      );
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  return {
    busy,
    run,
    status: (
      <p role="status" aria-live="polite">
        {message}
      </p>
    ),
  };
}
function BookingDefaults({ call }: { call: Call }) {
  const { busy, run, status } = useAction(),
    [rev, setRev] = useState<number | null>(null);
  const [notice, setNotice] = useState(""),
    [horizon, setHorizon] = useState(""),
    [grace, setGrace] = useState("");
  async function load() {
    setRev(null);
    const [a, b] = await Promise.all([
      call<{
        revision: number;
        min_notice_minutes: number | null;
        max_advance_days: number | null;
      }>("defaults", {}),
      call<{ revision: number; no_show_grace_minutes: number }>("grace", {}),
    ]);
    if (a.revision !== b.revision)
      throw Error("Settings changed during the read. Load again.");
    setNotice(a.min_notice_minutes?.toString() ?? "");
    setHorizon(a.max_advance_days?.toString() ?? "");
    setGrace(String(b.no_show_grace_minutes));
    setRev(a.revision);
    return "Booking settings loaded.";
  }
  return (
    <Panel title="Booking limits">
      <fieldset disabled={busy} className="grid gap-2">
        <button className={button} onClick={() => run(load)}>
          Load booking limits
        </button>
        {rev !== null && (
          <>
            <label>
              Minimum notice (minutes)
              <input
                className={field}
                type="number"
                min="0"
                value={notice}
                onChange={(e) => setNotice(e.target.value)}
              />
            </label>
            <label>
              Booking horizon (days)
              <input
                className={field}
                type="number"
                min="1"
                value={horizon}
                onChange={(e) => setHorizon(e.target.value)}
              />
            </label>
            <button
              className={button}
              onClick={() =>
                run(async () => {
                  if (!notice || !horizon)
                    throw Error("Enter notice and horizon.");
                  const r = await call<{ revision: number }>("save-defaults", {
                    expected: rev,
                    notice: Number(notice),
                    horizon: Number(horizon),
                  });
                  setRev(r.revision);
                  return "Booking limits saved.";
                })
              }
            >
              Save booking limits
            </button>
            <label>
              No-show grace (minutes)
              <input
                className={field}
                type="number"
                min="0"
                value={grace}
                onChange={(e) => setGrace(e.target.value)}
              />
            </label>
            <button
              className={button}
              onClick={() =>
                run(async () => {
                  if (!grace) throw Error("Enter a grace period.");
                  const r = await call<{ revision: number }>("save-grace", {
                    expected: rev,
                    minutes: Number(grace),
                  });
                  setRev(r.revision);
                  return "No-show grace saved.";
                })
              }
            >
              Save grace period
            </button>
          </>
        )}
      </fieldset>
      {status}
    </Panel>
  );
}
function WorkingWeek({ call, staff }: { call: Call; staff: string }) {
  const { busy, run, status } = useAction(),
    [week, setWeek] = useState<Week | null>(null),
    [days, setDays] = useState<string[]>([]);
  function show(saved: Week) {
    setWeek(saved);
    setDays(
      saved.week.map((day) =>
        day.map((p) => time(p.opens) + "-" + time(p.closes)).join(", "),
      ),
    );
  }
  return (
    <Panel title="Weekly working hours">
      <fieldset disabled={busy} className="grid gap-2">
        <button
          className={button}
          onClick={() =>
            run(async () => {
              show(await call("week", { practitioner: staff }));
              return "Saved week loaded.";
            })
          }
        >
          Load working week
        </button>
        {week && (
          <>
            <p>
              Times in {week.timezone}. Enter intervals such as 08:00-12:00,
              13:00-17:00. Leave closed days empty.
            </p>
            {weekdays.map((name, i) => (
              <label key={name}>
                {name}
                <input
                  className={field}
                  value={days[i]}
                  onChange={(e) =>
                    setDays(days.map((d, j) => (i === j ? e.target.value : d)))
                  }
                />
              </label>
            ))}
            <button
              className={button}
              onClick={() =>
                run(async () => {
                  const saved = await call<Week>("save-week", {
                    practitioner: staff,
                    expected: week.revision,
                    week: days.map(parseWorkingDay),
                  });
                  show(saved);
                  return "Working week saved. Review existing appointments on Calendar.";
                })
              }
            >
              Save working week
            </button>
          </>
        )}
      </fieldset>
      {status}
    </Panel>
  );
}
function Exceptions({
  call,
  staff,
  location,
}: {
  call: Call;
  staff: string;
  location: string;
}) {
  const { busy, run, status } = useAction(),
    [date, setDate] = useState(""),
    [kind, setKind] = useState("absence");
  const [opens, setOpens] = useState(""),
    [closes, setCloses] = useState(""),
    [day, setDay] = useState<Day | null>(null);
  const key = useRef(crypto.randomUUID());
  async function load() {
    if (!date) throw Error("Choose the local date.");
    const d = await call<Day>("day", {
      practitioner: staff,
      location,
      on_date: date,
    });
    setDay(d);
  }
  async function write(item?: Dated, extra = false) {
    const positive = item ? extra : kind === "extra",
      site = item ? item.location_id : kind === "closure" ? location : null;
    const args = {
      entry: item?.exception_id ?? key.current,
      practitioner: site ? null : staff,
      on_date: item?.local_date ?? date,
      opens: item || !opens ? null : minute(opens),
      closes: item || !closes ? null : minute(closes),
      expected: item?.revision ?? 0,
      cancel: !!item,
    };
    if (!item && !!opens !== !!closes)
      throw Error("Enter both times or leave both empty for the full day.");
    await call(
      positive ? "extra" : "exception",
      positive ? args : { ...args, location: site },
    );
    key.current = crypto.randomUUID();
    await load();
    return "Date change saved. Open Calendar and review affected appointments before contacting customers.";
  }
  return (
    <Panel title="Absences, closures and extra hours">
      <fieldset disabled={busy} className="grid gap-2">
        <label>
          Local date
          <input
            type="date"
            className={field}
            value={date}
            onChange={(e) => {
              setDate(e.target.value);
              setDay(null);
              key.current = crypto.randomUUID();
            }}
          />
        </label>
        <button
          className={button}
          onClick={() =>
            run(async () => {
              await load();
              return "Date loaded.";
            })
          }
        >
          Load date
        </button>
        {day && (
          <>
            <label>
              Change
              <select
                className={field}
                value={kind}
                onChange={(e) => setKind(e.target.value)}
              >
                <option value="absence">Practitioner absence</option>
                <option value="closure">Location closure</option>
                <option value="extra">Extra practitioner hours</option>
              </select>
            </label>
            <p>
              Leave both times empty for the whole local day. A location closure
              uses the location timezone.
            </p>
            <label>
              From
              <input
                type="time"
                className={field}
                value={opens}
                onChange={(e) => setOpens(e.target.value)}
              />
            </label>
            <label>
              Until
              <input
                type="time"
                className={field}
                value={closes}
                onChange={(e) => setCloses(e.target.value)}
              />
            </label>
            <button className={button} onClick={() => run(() => write())}>
              Save date change
            </button>
            {[
              ...(day.exclusions ?? []).map((item) => ({ item, extra: false })),
              ...(day.extra_periods ?? []).map((item) => ({
                item,
                extra: true,
              })),
            ].map(({ item, extra }) => (
              <div key={item.exception_id}>
                {extra
                  ? "Extra hours"
                  : item.location_id
                    ? "Location closure"
                    : "Practitioner absence"}{" "}
                · {item.local_date} · {item.timezone}{" "}
                <button
                  className={button}
                  onClick={() => run(() => write(item, extra))}
                >
                  Withdraw date change
                </button>
              </div>
            ))}
          </>
        )}
      </fieldset>
      {status}
    </Panel>
  );
}
const sourceLabels = {
  external: "Practitioner depends on an external diary",
  hours: "Location requires separate opening hours",
  capacity: "Location capacity must be reserved",
  resources: "Service requires shared equipment or another resource",
};
function SourceSettings({
  call,
  staff,
  location,
  service,
}: {
  call: Call;
  staff: string;
  location: string;
  service: string;
}) {
  const { busy, run, status } = useAction(),
    [value, setValue] = useState<Sources | null>(null);
  const key = useRef(crypto.randomUUID());
  const selection = { practitioner: staff, site: location, service };
  return (
    <Panel title="Booking grid and required capacity">
      <fieldset disabled={busy} className="grid gap-2">
        <button
          className={button}
          onClick={() =>
            run(async () => {
              setValue(
                await call("sources", {
                  ...selection,
                  expected: null,
                  operation_id: null,
                  requirements: null,
                }),
              );
              key.current = crypto.randomUUID();
              return "Capacity settings loaded.";
            })
          }
        >
          Load capacity settings
        </button>
        {value && (
          <>
            <p>
              Grid and diary settings apply to this practitioner. Location
              requirements apply to every service there. A required connected
              source blocks bookings until it can be enforced.
            </p>
            <label>
              Grid in minutes
              <input
                className={field}
                type="number"
                min="1"
                max="1440"
                value={value.grid ?? ""}
                onChange={(e) =>
                  setValue({
                    ...value,
                    grid: e.target.value ? Number(e.target.value) : null,
                  })
                }
              />
            </label>
            {(Object.keys(sourceLabels) as (keyof typeof sourceLabels)[]).map(
              (k) => (
                <label key={k}>
                  {sourceLabels[k]}
                  <select
                    className={field}
                    value={value[k] === null ? "" : String(value[k])}
                    onChange={(e) =>
                      setValue({
                        ...value,
                        [k]:
                          e.target.value === ""
                            ? null
                            : e.target.value === "true",
                      })
                    }
                  >
                    <option value="">Confirm requirement</option>
                    <option value="true">Required</option>
                    <option value="false">Confirmed unnecessary</option>
                  </select>
                </label>
              ),
            )}
            <label>
              <input
                type="checkbox"
                checked={value.attendance}
                onChange={(e) =>
                  setValue({ ...value, attendance: e.target.checked })
                }
              />{" "}
              Require attendance confirmation for new operator bookings of this
              service at this location
            </label>
            <button
              className={button}
              onClick={() =>
                run(async () => {
                  const { revision, ...requirements } = value;
                  if (Object.values(requirements).some((v) => v === null))
                    throw Error(
                      "Confirm the grid and each capacity requirement.",
                    );
                  const res = await call<{ revision: number }>("sources", {
                    ...selection,
                    expected: revision,
                    operation_id: key.current,
                    requirements,
                  });
                  setValue({ ...value, revision: res.revision });
                  key.current = crypto.randomUUID();
                  return "Capacity requirements saved.";
                })
              }
            >
              Save capacity requirements
            </button>
          </>
        )}
      </fieldset>
      {status}
    </Panel>
  );
}
