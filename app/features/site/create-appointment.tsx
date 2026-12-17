import {SeriesEditor,SeriesRecovery} from "./appointment-series";
import { BookingRequirements, CaptureSummary } from "./booking-requirements";
import {
  assistedProof,
  type BookingForm,
  type AssistedCapture,
} from "../../lib/assisted-booking";
import { RegisterCustomer } from "./register-customer";
import { useEffect, useRef, useState } from "react";
import {
  creationDecision,
  creationErrors,
  creationReceipt,
  type BookingChoice,
  type CreationDecision,
  type CreationReceipt,
  type CreationReview,
} from "../../lib/appointment-creation";
import {
  workspacePath,
  type WorkspaceTenant,
} from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

type Step =
  | "customer"
  | "service"
  | "location"
  | "practitioner"
  | "requirements"
  | "time"
  | "review";
const emptyDay = {
  starts: [] as number[],
  timezone: "",
  date: "",
  form: undefined as BookingForm | undefined,
};
function clock(ms: number, zone: string) {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: zone,
  }).format(ms);
}
export function CreateAppointment({
  tenant,
  subject,
  suggested,
}: {
  tenant: WorkspaceTenant;
  subject: string;
  suggested?: BookingChoice;
}) {
  const request = useWorkspaceRequest(),
    root = "/api/workspace/tenants/" + tenant.id + "/creation/";
  const prefix = "reserve.creation." + subject + "." + tenant.id + ".";
  const [step, setStep] = useState<Step>("customer"),
    [search, setSearch] = useState(""),
    [date, setDate] = useState("");
  const [rows, setRows] = useState<BookingChoice[]>([]),
    [searched, setSearched] = useState(false),
    [more, setMore] = useState(false);
  const [selected, select] = useState({
    customer: "",
    service: "",
    location: "",
    practitioner: "",
  });
  const [day, setDay] = useState(emptyDay),
    [start, setStart] = useState(""),
    [offer, setOffer] = useState<CreationReview | null>(null);
  const [capture, setCapture] = useState<AssistedCapture | null>(null),
    [recoveryForm, setRecoveryForm] = useState<BookingForm | null>(null);
  const [receipt, setReceipt] = useState<CreationReceipt | null>(null),
    [pending, setPending] = useState<CreationDecision[]>([]);
  const [ready, setReady] = useState(false),
    [busy, setBusy] = useState(false),
    [message, setMessage] = useState(""),
    [miss, setMiss] = useState("");
  const serial = useRef(0),
    writing = useRef(false),
    alive = useRef(false);
  function journal() {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(prefix))
      .sort()
      .map((k) => {
        const d = creationDecision(
          JSON.parse(localStorage.getItem(k) ?? "null"),
        );
        if (!d || k !== prefix + d.request_key)
          throw Error("Recovery record unavailable");
        return d;
      });
  }
  useEffect(() => {
    alive.current = true;
    const restore = () => {
      try {
        setPending(journal());
        setReady(true);
      } catch {
        setReady(false);
        setMessage(
          "Booking recovery storage is unavailable. Restore access before submitting.",
        );
      }
    };
    restore();
    window.addEventListener("storage", restore);
    return () => {
      alive.current = false;
      serial.current++;
      window.removeEventListener("storage", restore);
    };
  }, [prefix]);
  const caps = tenant.capabilities;
  const [ownDetail, setOwnDetail] = useState("");
  useEffect(() => {
    if (
      !receipt ||
      !caps.includes("appointments.read_own") ||
      caps.includes("appointments.read_all")
    )
      return;
    let current = true;
    void request(
      "/api/workspace/tenants/" +
        tenant.id +
        "/appointments/" +
        receipt.appointment_id,
    )
      .then((r) => {
        if (current && r.ok) setOwnDetail(receipt.appointment_id);
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [request, receipt, tenant.id, caps]);
  const [registering, setRegistering] = useState(false);
  const canSelect =
    caps.includes("appointments.create") &&
    ["customers.read_all", "services.read", "staff.read"].every((c) =>
      caps.includes(c),
    ) &&
    caps.some(
      (c) => c === "availability.read_all" || c === "availability.manage_all",
    );
  async function post<T>(op: string, data: object) {
    const r = await request(root + op, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    if (!r.ok) {
      const v = await r.json<{ error?: string }>();
      throw Error(v.error ?? "outcome_unverified");
    }
    return r.json<T>();
  }
  function clearRead() {
    serial.current++;
    setRows([]);
    setMore(false);
    setSearched(false);
    setOffer(null);
    setCapture(null);
    setRecoveryForm(null);
    setStart("");
    setDay(emptyDay);
    setMessage("");
    setBusy(false);
  }
  async function read<T>(op: string, data: object, accept: (v: T) => void) {
    const id = ++serial.current;
    setBusy(true);
    setMessage("");
    try {
      const v = await post<T>(op, data);
      if (alive.current && id === serial.current) accept(v);
    } catch (e) {
      if (alive.current && id === serial.current)
        setMessage(
          creationErrors[(e as Error).message] ??
            "Booking information is unavailable. Try again.",
        );
    } finally {
      if (alive.current && id === serial.current) setBusy(false);
    }
  }
  function list(
    stage: Step,
    selection: typeof selected,
    after: string | null = null,
  ) {
    const customers = stage === "customer";
    void read<BookingChoice[]>(
      customers ? "customers" : "choices",
      customers
        ? { search: search.trim(), after_id: after }
        : {
            service: stage === "service" ? null : selection.service,
            location: stage === "practitioner" ? selection.location : null,
            after_id: after,
          },
      (v) => {
        setRows(after ? [...rows, ...v] : v);
        setMore(v.length === (customers ? 10 : 30));
        setSearched(true);
      },
    );
  }
  function choose(row: BookingChoice) {
    if (step === "time" || step === "review" || step === "requirements") return;
    const next = { ...selected, [step]: row.id };
    select(next);
    clearRead();
    const stage = (
      {
        customer: "service",
        service: "location",
        location: "practitioner",
        practitioner: "time",
      } as const
    )[step];
    setStep(stage);
    if (stage !== "time") list(stage, next);
  }
  function reset() {
    clearRead();
    setStep("customer");
    select({ customer: "", service: "", location: "", practitioner: "" });
    setSearch("");
    setDate("");
    setReceipt(null);
  }
  async function submit(
    d: CreationDecision,
    kind: "new" | "receipt" | "retry" | "close-expired",
    supplied?: AssistedCapture,
  ) {
    if (writing.current) return;
    writing.current = true;
    setBusy(true);
    setMessage("");
    let persisted = false;
    try {
      if (kind === "new") {
        const existing = journal();
        if (existing.length) {
          setPending(existing);
          return;
        }
        localStorage.setItem(prefix + d.request_key, JSON.stringify(d));
      }
      const saved = journal();
      if (
        !saved.some(
          (x) =>
            x.request_key === d.request_key &&
            JSON.stringify(x) === JSON.stringify(d),
        )
      )
        throw Error("storage");
      persisted = true;
      setPending(saved);
      const v = await post<{ recorded?: boolean; expired?: boolean }>(
        kind === "receipt" || kind === "close-expired" ? kind : "commit",
        supplied && kind !== "receipt" ? { ...d, capture: supplied } : d,
      );
      if (!alive.current) return;
      if (kind === "close-expired" && v.expired === true) {
        localStorage.removeItem(prefix + d.request_key);
        setPending(journal());
        setMiss("");
        reset();
        setMessage(
          "The expired attempt was closed. You can review a new booking.",
        );
        return;
      }
      if (kind === "receipt" && v.recorded === false) {
        setMiss(d.request_key);
        if (assistedProof.test(d.review)) {
          const f = await post<BookingForm>("requirements", {
            customer: d.customer,
            service: d.service,
            location: d.location,
          });
          if (!alive.current) return;
          setRecoveryForm(f);
        }
        setMessage(
          "No receipt was found. Retry this exact booking to resolve it.",
        );
        return;
      }
      const confirmed = creationReceipt(v, d);
      if (!confirmed) throw Error("outcome_unverified");
      localStorage.removeItem(prefix + d.request_key);
      setPending(journal());
      setReceipt(confirmed);
      setCapture(null);
      setRecoveryForm(null);
      setMiss("");
      setOffer(null);
    } catch (e) {
      if (!alive.current) return;
      const reason = (e as Error).message;
      if (
        persisted &&
        kind !== "receipt" &&
        kind !== "close-expired" &&
        Object.hasOwn(creationErrors, reason) &&
        !["access_denied", "idempotency_conflict"].includes(reason)
      ) {
        localStorage.removeItem(prefix + d.request_key);
        setPending(journal());
        clearRead();
        setStep("time");
        setMiss("");
      }
      setMessage(
        creationErrors[reason] ??
          (persisted
            ? "Booking outcome is unconfirmed. Check its receipt before continuing."
            : "Recovery storage is unavailable. Booking was not submitted."),
      );
    } finally {
      writing.current = false;
      if (alive.current) setBusy(false);
    }
  }
  function review(supplied?: AssistedCapture) {
    void read<CreationReview>(
      "review",
      {
        ...selected,
        start_ms: Number(start),
        ...(supplied ? { capture: supplied } : {}),
      },
      (v) => {
        setCapture(supplied ?? null);
        setOffer(v);
        setStep("review");
      },
    );
  }
  return (
    <section className="ws-create" aria-label="Operator booking">
      {message && <p role="alert">{message}</p>}
      {ready && canSelect && step==="customer" && <SeriesRecovery tenant={tenant.id} subject={subject}/>}
      {receipt && (
        <section role="status">
          <h2>Appointment booked</h2>
          <p>
            Booking reference <strong>{receipt.booking_ref}</strong>
          </p>
          {(caps.includes("appointments.read_all") ||
            ownDetail === receipt.appointment_id) && (
            <a
              href={workspacePath(
                tenant.id,
                "appointments/" + receipt.appointment_id,
              )}
            >
              Open appointment
            </a>
          )}
          <p>
            <a href={workspacePath(tenant.id, "today")}>Return to Today</a> ·{" "}
            <a href={workspacePath(tenant.id, "calendar")}>Open Calendar</a>
          </p>
          <button onClick={reset}>Start another booking</button>
        </section>
      )}
      {step === "customer" &&
        !receipt &&
        !pending.length &&
        ready &&
        tenant.status === "ACTIVE" &&
        caps.includes("customers.create") && (
          <RegisterCustomer
            subject={subject}
            tenant={tenant.id}
            canBook={canSelect}
            active={registering}
            setActive={setRegistering}
            select={(id) => {
              setRegistering(false);
              choose({ id, label: "" });
            }}
          />
        )}
      {pending.length > 0 ? (
        <section>
          <h2>Recover a booking</h2>
          {pending.map((d) => (
            <div key={d.request_key}>
              <p>Booking attempt {d.request_key.slice(-8)}</p>
              <button disabled={busy} onClick={() => void submit(d, "receipt")}>
                Check booking receipt
              </button>
              {miss === d.request_key && assistedProof.test(d.review) && (
                <button
                  disabled={busy}
                  onClick={() => void submit(d, "close-expired")}
                >
                  Close expired attempt
                </button>
              )}
              {miss === d.request_key &&
                assistedProof.test(d.review) &&
                recoveryForm && (
                  <BookingRequirements
                    key={d.request_key}
                    form={recoveryForm}
                    initial={capture}
                    busy={busy}
                    label="Retry exact booking"
                    submit={(v) => void submit(d, "retry", v)}
                  />
                )}
              {miss === d.request_key && !assistedProof.test(d.review) && (
                <button disabled={busy} onClick={() => void submit(d, "retry")}>
                  Retry exact booking
                </button>
              )}
            </div>
          ))}
        </section>
      ) : !ready || receipt || registering ? null : !canSelect ? (
        <p>
          Booking requires independent Appointment creation and Customer,
          Service, Staff and availability permissions.
        </p>
      ) : (
        <>
          {step === "customer" && (
            <>
              {suggested && (
                <button disabled={busy} onClick={() => choose(suggested)}>
                  Book for {suggested.label}
                </button>
              )}
              <h2>Find an existing customer</h2>
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  list("customer", selected);
                }}
              >
                <label>
                  Full name, email, phone or customer ID
                  <input
                    value={search}
                    maxLength={160}
                    onChange={(e) => {
                      clearRead();
                      setSearch(e.target.value);
                    }}
                  />
                </label>
                <button disabled={busy || search.trim().length < 2}>
                  Find customer
                </button>
              </form>
            </>
          )}
          {["service", "location", "practitioner"].includes(step) && (
            <h2>Choose a {step}</h2>
          )}
          {["customer", "service", "location", "practitioner"].includes(
            step,
          ) && (
            <>
              <ul>
                {rows.map((row) => (
                  <li key={row.id}>
                    <button disabled={busy} onClick={() => choose(row)}>
                      {row.label}
                      {step === "customer" && (
                        <small>
                          {" "}
                          · {row.id}
                          {row.phone_suffix
                            ? " · phone ending " + row.phone_suffix
                            : ""}
                        </small>
                      )}
                    </button>
                  </li>
                ))}
              </ul>
              {searched && !rows.length && (
                <p>
                  {step === "customer"
                    ? "No matching customer found in this business."
                    : "No eligible options for this selection."}
                </p>
              )}
              {more && (
                <button
                  disabled={busy}
                  onClick={() => list(step, selected, rows.at(-1)!.id)}
                >
                  More results
                </button>
              )}
            </>
          )}
          {step === "time" && (
            <>
              <SeriesEditor tenant={tenant} subject={subject} selection={selected}/>
              <h2>Choose an available time</h2>
              <label>
                Practitioner’s local date
                <input
                  type="date"
                  value={date}
                  onChange={(e) => {
                    clearRead();
                    setDate(e.target.value);
                  }}
                />
              </label>
              <button
                disabled={!date || busy}
                onClick={() =>
                  void read<typeof emptyDay>(
                    "day",
                    { ...selected, on_date: date },
                    (v) => {
                      setDay(v);
                      setStart("");
                      setOffer(null);
                    },
                  )
                }
              >
                Find times
              </button>
              {day.date &&
                (!day.starts.length ? (
                  <p>No available starts on this date.</p>
                ) : (
                  <>
                    <label>
                      Available time ({day.timezone})
                      <select
                        value={start}
                        onChange={(e) => {
                          serial.current++;
                          setBusy(false);
                          setOffer(null);
                          setStart(e.target.value);
                        }}
                      >
                        <option value="">Select a time</option>
                        {day.starts.map((ms) => (
                          <option key={ms} value={ms}>
                            {clock(ms, day.timezone)}
                          </option>
                        ))}
                      </select>
                    </label>
                    <button
                      disabled={!start || busy}
                      onClick={() =>
                        day.form?.items.length
                          ? setStep("requirements")
                          : review()
                      }
                    >
                      Review booking
                    </button>
                  </>
                ))}
            </>
          )}
          {step === "requirements" && day.form && (
            <BookingRequirements
              form={day.form}
              initial={capture}
              busy={busy}
              submit={review}
              label="Review appointment"
            />
          )}
          {step === "requirements" &&
            day.form &&
            day.form.items.every((item) => !item.required) && (
              <button disabled={busy} onClick={() => review()}>
                Continue without optional responses
              </button>
            )}
          {step === "review" && offer && (
            <>
              <h2>Review appointment</h2>
              <dl>
                {Object.entries({
                  Customer: offer.customer_name,
                  "Customer reference": selected.customer,
                  Service: offer.service_name,
                  Location: offer.location_name,
                  Practitioner: offer.staff_name,
                  "Practitioner time":
                    clock(offer.start_ms, offer.practitioner_timezone) +
                    " · " +
                    offer.practitioner_timezone,
                  ...(offer.location_timezone !== offer.practitioner_timezone
                    ? {
                        "Location time":
                          clock(offer.start_ms, offer.location_timezone) +
                          " · " +
                          offer.location_timezone,
                      }
                    : {}),
                  ...(offer.business_timezone !== offer.practitioner_timezone
                    ? {
                        "Business time":
                          clock(offer.start_ms, offer.business_timezone) +
                          " · " +
                          offer.business_timezone,
                      }
                    : {}),
                  Duration: offer.duration_minutes + " minutes",
                  "Minimum notice": offer.notice_minutes + " minutes",
                  "Booking horizon": offer.horizon_days + " days",
                  "Start interval": offer.grid_minutes + " minutes",
                  Buffers:
                    offer.buffer_before_minutes +
                    " minutes before, " +
                    offer.buffer_after_minutes +
                    " after",
                }).map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
              </dl>
              {capture && day.form && (
                <>
                  <CaptureSummary capture={capture} form={day.form} />
                  <button
                    disabled={busy}
                    onClick={() => {
                      setOffer(null);
                      setStep("requirements");
                    }}
                  >
                    Edit responses
                  </button>
                </>
              )}
              <p>This time remains available to others until you confirm.</p>
              <button
                disabled={busy}
                onClick={() =>
                  void submit(
                    {
                      ...selected,
                      start_ms: offer.start_ms,
                      review: offer.review,
                      request_key: crypto.randomUUID(),
                    },
                    "new",
                    capture ?? undefined,
                  )
                }
              >
                Confirm booking
              </button>
            </>
          )}
          {step !== "customer" && (
            <button disabled={writing.current} onClick={reset}>
              {step === "requirements" || capture
                ? "Discard and change selection"
                : "Change selection"}
            </button>
          )}
          <a href={workspacePath(tenant.id)}>Exit booking</a>
        </>
      )}
      {busy && (
        <p role="status">
          {writing.current ? "Checking booking outcome…" : "Loading…"}
        </p>
      )}
    </section>
  );
}
