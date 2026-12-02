import { useEffect, useRef, useState } from "react";
import { type WorkspaceTenant } from "../../lib/workspace-context";
import {
  contactReceipt,
  decision,
  type Contacts,
  type ContactDecision,
  type CustomerProfile,
  type CustomerChoice,
  type ContactReview,
  type ContactReceipt,
} from "../../lib/customer-contacts";
import { useWorkspaceRequest } from "./workspace-request";
import { CreateAppointment } from "./create-appointment";

const labels = { email: "Email", telephone: "Telephone" };
const fields = ["email", "telephone"] as const;
const messages: Record<string, string> = {
  access_denied: "Your Customer access has changed.",
  invalid_contacts:
    "Enter a valid email or international telephone, or explicitly remove the value.",
  unchanged_contacts: "The normalized contact values are unchanged.",
  stale_revision:
    "Another correction changed this profile. Review its current values.",
  request_conflict:
    "These details differ from the original reviewed correction.",
  profile_unavailable: "This Customer profile is unavailable.",
  storage: "Recovery storage is unavailable. Restore access before saving.",
  transport_unconfirmed:
    "The response was lost. Check the correction receipt before retrying.",
  database_cancelled:
    "The database cancelled this request. Check the receipt for any pending correction.",
  serialization_exhausted:
    "Concurrent writes prevented a verified response. Check the receipt for any pending correction.",
};
export function CustomerContacts({
  subject,
  tenant,
}: {
  subject: string;
  tenant: WorkspaceTenant;
}) {
  const request = useWorkspaceRequest(),
    prefix = "reserve.contacts." + subject + "." + tenant.id + ".";
  const edit = tenant.capabilities.includes("customers.update");
  const book =
    ["appointments.create", "services.read", "staff.read"].every((x) =>
      tenant.capabilities.includes(x),
    ) &&
    tenant.capabilities.some((x) =>
      ["availability.read_all", "availability.manage_all"].includes(x),
    );
  const [query, setQuery] = useState(""),
    [choices, setChoices] = useState<CustomerChoice[]>([]),
    [searched, setSearched] = useState(false),
    [more, setMore] = useState(false);
  const [current, setCurrent] = useState<CustomerProfile | null>(null),
    [draft, setDraft] = useState<Contacts | null>(null),
    [key, setKey] = useState(""),
    [offer, setOffer] = useState<ContactReview | null>(null);
  const [pending, setPending] = useState<ContactDecision[]>([]),
    [retry, setRetry] = useState<ContactDecision | null>(null),
    [receipt, setReceipt] = useState<ContactReceipt | null>(null);
  const [booking, setBooking] = useState(false),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState(""),
    [storageOK, setStorageOK] = useState(true);
  const live = useRef(false),
    serial = useRef(0),
    locked = useRef(false);
  function journal() {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(prefix))
      .map((k) => {
        const d: unknown = JSON.parse(localStorage.getItem(k) ?? "null");
        if (!decision(d) || k !== prefix + d.request_key)
          throw Error("storage");
        return d;
      });
  }
  useEffect(() => {
    live.current = true;
    const restore = () => {
      try {
        setPending(journal());
        setStorageOK(true);
      } catch {
        setStorageOK(false);
        setNotice(messages.storage);
      }
    };
    restore();
    window.addEventListener("storage", restore);
    return () => {
      live.current = false;
      serial.current++;
      window.removeEventListener("storage", restore);
    };
  }, [prefix]);
  async function post<T>(op: string, data: object) {
    const r = await request(
      "/api/workspace/tenants/" + tenant.id + "/contacts/" + op,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
    );
    if (!r.ok) {
      const err = await r.json<{ error?: string }>();
      throw Error(err.error ?? "unconfirmed");
    }
    return r.json<T>();
  }
  function clearEdit() {
    setDraft(null);
    setRetry(null);
    setOffer(null);
    setKey("");
  }
  async function run(fn: (valid: () => boolean) => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    const n = ++serial.current,
      valid = () => live.current && n === serial.current;
    setBusy(true);
    setNotice("");
    try {
      await fn(valid);
    } catch (e) {
      if (valid()) {
        const cause = (e as Error).message;
        setNotice(
          messages[cause] ??
            "The result could not be verified. Check any pending receipt before continuing.",
        );
        if (cause === "access_denied") {
          clearEdit();
          setCurrent(null);
          setChoices([]);
          setReceipt(null);
        }
      }
    } finally {
      locked.current = false;
      if (live.current) setBusy(false);
    }
  }
  function remember(d: ContactDecision) {
    localStorage.setItem(prefix + d.request_key, JSON.stringify(d));
    setPending(journal());
  }
  function forget(d: ContactDecision) {
    localStorage.removeItem(prefix + d.request_key);
    setPending(journal());
  }
  async function detail(customer: string, valid: () => boolean) {
    const v = await post<CustomerProfile>("detail", { customer });
    if (valid()) setCurrent(v);
    return v;
  }
  async function lookup(after: string | null) {
    await run(async (valid) => {
      const rows = await post<CustomerChoice[]>("search", {
        search: query.trim(),
        after_id: after,
      });
      if (valid()) {
        setChoices(after ? [...choices, ...rows] : rows);
        setMore(rows.length === 10);
        setSearched(true);
      }
    });
  }
  function start(p: CustomerProfile) {
    setDraft({ email: p.email, telephone: p.telephone });
    setReceipt(null);
    setKey(crypto.randomUUID());
    setNotice("");
  }
  function review() {
    if (!draft || !current) return;
    void run(async (valid) => {
      const v = await post<ContactReview>("review", {
        customer: current.customer,
        expected: current.revision,
        request_key: key,
        contacts: draft,
      }).catch(async (e) => {
        if ((e as Error).message === "stale_revision" && valid()) {
          if (retry) {
            setRetry(null);
            setDraft(null);
          } else clearEdit();
          await detail(current.customer, valid);
        }
        throw e;
      });
      if (!valid()) return;
      if (retry && retry.review !== v.review) throw Error("request_conflict");
      setOffer(v);
    });
  }
  function save() {
    if (!offer || !current) return;
    void run(async (valid) => {
      const d: ContactDecision = {
        customer: current.customer,
        expected: current.revision,
        request_key: key,
        review: offer.review,
      };
      const saved = journal();
      if (!retry && saved.length) {
        setPending(saved);
        clearEdit();
        return;
      }
      if (
        retry &&
        !saved.some(
          (x) => x.request_key === d.request_key && x.review === d.review,
        )
      )
        throw Error("storage");
      remember(d);
      clearEdit();
      let v: unknown;
      try {
        v = await post("commit", { ...d, contacts: offer.proposed });
      } catch (e) {
        if (valid() && (e as Error).message === "stale_revision") {
          forget(d);
          await detail(d.customer, valid);
        }
        throw e;
      }
      if (!valid()) return;
      if (!contactReceipt(v, d)) throw Error("unconfirmed");
      forget(d);
      setReceipt(v);
      setCurrent(null);
      await detail(d.customer, valid);
    });
  }
  function recover(d: ContactDecision) {
    void run(async (valid) => {
      const v = await post<
        ContactReceipt | { recorded: false; obsolete: boolean }
      >("receipt", d);
      if (!valid()) return;
      if (contactReceipt(v, d)) {
        forget(d);
        clearEdit();
        setReceipt(v);
        setCurrent(null);
        await detail(d.customer, valid);
        return;
      }
      if (!("recorded" in v) || v.recorded !== false)
        throw Error("unconfirmed");
      if (v.obsolete) {
        forget(d);
        clearEdit();
        await detail(d.customer, valid);
        throw Error("stale_revision");
      }
      const p = await detail(d.customer, valid);
      if (!valid()) return;
      if (p.revision !== d.expected) {
        setNotice("The profile changed. Check the original receipt again.");
        return;
      }
      setRetry(d);
      setKey(d.request_key);
      setDraft({ email: p.email, telephone: p.telephone });
      setOffer(null);
      setReceipt(null);
      setNotice(
        "No receipt was found. Re-enter the original changes and review them to retry.",
      );
    });
  }
  const display = (v: string | null) => v ?? "Not supplied";
  if (booking && current)
    return (
      <>
        <button onClick={() => setBooking(false)}>Return to customer</button>
        <CreateAppointment
          subject={subject}
          tenant={tenant}
          suggested={{
            id: current.customer,
            label: current.given_name + " " + current.surname,
          }}
        />
      </>
    );
  return (
    <section className="ws-create ws-contacts" aria-label="Customer management">
      {notice && <p role="alert">{notice}</p>}
      {receipt && (
        <p role="status">Correction recorded at revision {receipt.revision}.</p>
      )}
      {busy && <p role="status">Checking customer information…</p>}
      {edit && pending.length > 0 && !retry ? (
        <>
          <h2>Recover contact correction</h2>
          {pending.map((d) => (
            <p key={d.request_key}>
              Correction {d.request_key.slice(-8)}{" "}
              <button disabled={busy || !edit} onClick={() => recover(d)}>
                Check correction receipt
              </button>
            </p>
          ))}
        </>
      ) : offer ? (
        <>
          <h2>Review contact correction</h2>
          <p>
            {offer.current.given_name} {offer.current.surname} · revision{" "}
            {offer.current.revision}
          </p>
          <table>
            <thead>
              <tr>
                <th>Contact</th>
                <th>Current</th>
                <th>Proposed</th>
              </tr>
            </thead>
            <tbody>
              {fields.map((k) => (
                <tr key={k}>
                  <th>{labels[k]}</th>
                  <td>{display(offer.current[k])}</td>
                  <td>{display(offer.proposed[k])}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <button disabled={busy} onClick={save}>
            Confirm contact correction
          </button>
          <button disabled={busy} onClick={() => setOffer(null)}>
            Edit proposed values
          </button>
          <button disabled={busy} onClick={clearEdit}>
            Discard changes
          </button>
        </>
      ) : draft && current ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            review();
          }}
        >
          <h2>Edit contact details</h2>
          {fields.map((k) => (
            <div key={k}>
              <label>
                {labels[k]}
                <input
                  type={k === "email" ? "email" : "tel"}
                  autoComplete="off"
                  disabled={busy || (current[k] !== null && draft[k] === null)}
                  value={draft[k] ?? ""}
                  maxLength={k === "email" ? 254 : 40}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      [k]:
                        e.target.value === "" && current[k] === null
                          ? null
                          : e.target.value,
                    })
                  }
                />
              </label>
              {current[k] !== null && (
                <label className="contact-remove">
                  <input
                    type="checkbox"
                    checked={draft[k] === null}
                    disabled={busy}
                    onChange={(e) =>
                      setDraft({
                        ...draft,
                        [k]: e.target.checked ? null : current[k],
                      })
                    }
                  />
                  Remove {labels[k].toLowerCase()}
                </label>
              )}
            </div>
          ))}
          <button disabled={busy}>Review changes</button>
          <button type="button" disabled={busy} onClick={clearEdit}>
            Discard changes
          </button>
        </form>
      ) : current ? (
        <>
          <h2>
            {current.given_name} {current.surname}
          </h2>

          <dl>
            {Object.entries({
              "Customer reference": current.customer,
              "Given name": current.given_name,
              Surname: current.surname,
              Email: display(current.email),
              Telephone: display(current.telephone),
              "Profile revision": current.revision,
            }).map(([k, v]) => (
              <div key={k}>
                <dt>{k}</dt>
                <dd>{v}</dd>
              </div>
            ))}
          </dl>
          {edit ? (
            <button
              disabled={busy || !storageOK}
              onClick={() => start(current)}
            >
              Edit contact details
            </button>
          ) : (
            <p>Read-only access</p>
          )}
          <button
            disabled={busy}
            onClick={() =>
              void run(async (valid) => {
                await detail(current.customer, valid);
              })
            }
          >
            Refresh profile
          </button>
          {book && (
            <button disabled={busy} onClick={() => setBooking(true)}>
              New appointment
            </button>
          )}
          <button
            disabled={busy}
            onClick={() => {
              setCurrent(null);
              setChoices([]);
              setQuery("");
              setSearched(false);
              setMore(false);
              setReceipt(null);
              setNotice("");
            }}
          >
            Find another customer
          </button>
        </>
      ) : (
        <>
          <h2>Find a customer</h2>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void lookup(null);
            }}
          >
            <label>
              Full name, email, phone or customer ID
              <input
                value={query}
                maxLength={254}
                onChange={(e) => {
                  serial.current++;
                  setQuery(e.target.value);
                  setChoices([]);
                  setSearched(false);
                  setMore(false);
                  setNotice("");
                }}
              />
            </label>
            <button disabled={busy || query.trim().length < 2}>
              Find customer
            </button>
          </form>
          {searched && !choices.length && (
            <p>No matching Customer profile was found in this business.</p>
          )}
          <ul>
            {choices.map((c) => (
              <li key={c.id}>
                <button
                  disabled={busy}
                  onClick={() =>
                    void run(async (valid) => {
                      await detail(c.id, valid);
                    })
                  }
                >
                  {c.label}
                  <small>
                    {c.id}
                    {c.phone_suffix && " · phone ending " + c.phone_suffix}
                  </small>
                </button>
              </li>
            ))}
          </ul>
          {more && (
            <button
              disabled={busy}
              onClick={() => void lookup(choices.at(-1)!.id)}
            >
              More results
            </button>
          )}
        </>
      )}
    </section>
  );
}
