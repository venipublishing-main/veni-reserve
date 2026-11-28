import { useEffect, useRef, useState } from "react";
import {
  registrationKey,
  registered,
  reviewed,
  type Profile,
  type RegistrationKey,
  type RegistrationReceipt,
  type RegistrationReview,
} from "../../lib/customer-registration";
import { workspacePath } from "../../lib/workspace-context";
import { useWorkspaceRequest } from "./workspace-request";

const empty: Profile = {
  given_name: "",
  surname: "",
  email: "",
  telephone: "",
};
const fields = [
  ["given_name", "Given name"],
  ["surname", "Surname"],
  ["email", "Email (optional)"],
  ["telephone", "International telephone (optional)"],
] as const;

export function RegisterCustomer({
  subject,
  tenant,
  canBook,
  active,
  setActive,
  select,
}: {
  subject: string;
  tenant: string;
  canBook: boolean;
  active: boolean;
  setActive: (v: boolean) => void;
  select: (id: string) => void;
}) {
  const request = useWorkspaceRequest(),
    prefix = "reserve.registration." + subject + "." + tenant + ".";
  const [profile, setProfile] = useState<Profile>(empty),
    [draft, setDraft] = useState(""),
    [offer, setOffer] = useState<RegistrationReview | null>(null);
  const [pending, setPending] = useState<RegistrationKey[]>([]),
    [retry, setRetry] = useState<RegistrationKey | null>(null);
  const [receipt, setReceipt] = useState<RegistrationReceipt | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const [cursor, setCursor] = useState<string | null>(null);
  const live = useRef(false),
    lock = useRef(false);
  function stored() {
    return Object.keys(localStorage)
      .filter((k) => k.startsWith(prefix))
      .map((k) => {
        const v: unknown = JSON.parse(localStorage.getItem(k) ?? "null");
        if (!registrationKey(v) || k !== prefix + v.request_key)
          throw Error("storage");
        return v;
      });
  }
  useEffect(() => {
    live.current = true;
    const load = () => {
      try {
        const rows = stored();
        setPending(rows);
        if (rows.length) setActive(true);
      } catch {
        setError("Registration recovery storage is unavailable.");
      }
    };
    load();
    window.addEventListener("storage", load);
    return () => {
      live.current = false;
      window.removeEventListener("storage", load);
    };
  }, [prefix, setActive]);
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      if (live.current)
        setError(
          (
            {
              invalid_profile:
                "Check both names, the email address and the international telephone number.",
              registration_conflict:
                "The details differ from the original reviewed registration. Check the receipt and re-enter the original details.",
              access_denied: "Your registration access has changed.",
              storage: "Registration recovery storage is unavailable.",
            } as Record<string, string>
          )[(e as Error).message] ??
            "Registration could not be verified. Check the receipt for any pending submission.",
        );
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function post(op: string, data: object) {
    const r = await request(
      "/api/workspace/tenants/" + tenant + "/creation/" + op,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
    );
    const v = await r.json<{ error?: string }>();
    if (!r.ok) throw Error(v.error ?? "unknown");
    return v as unknown;
  }
  function begin() {
    const rows = stored();
    setPending(rows);
    setReceipt(null);
    setOffer(null);
    setRetry(null);
    setProfile(empty);
    setDraft(rows.length ? "" : crypto.randomUUID());
    setActive(true);
  }
  async function review(after: string | null = null) {
    const key = retry?.request_key ?? draft;
    const v = await post("register-review", {
      profile,
      request_key: key,
      after_id: after,
    });
    if (!live.current) return;
    if (!reviewed(v)) throw Error("unknown");
    if (retry && retry.review !== v.review)
      throw Error("registration_conflict");
    const page = v.matches;
    setCursor(page?.length === 10 ? page[9].id : null);
    setOffer({
      ...v,
      matches:
        after && offer?.matches && page ? [...offer.matches, ...page] : page,
    });
  }
  async function commit() {
    if (!offer) return;
    const original = retry ?? { request_key: draft, review: offer.review };
    const saved = stored();
    if (!retry && saved.length) {
      setOffer(null);
      setPending(saved);
      return;
    }
    if (
      retry &&
      !saved.some(
        (v) => v.request_key === retry.request_key && v.review === retry.review,
      )
    )
      throw Error("storage");
    localStorage.setItem(
      prefix + original.request_key,
      JSON.stringify(original),
    );
    setPending(stored());
    setOffer(null);
    setRetry(null);
    const v = await post("register", { ...original, profile: offer.profile });
    if (!live.current) return;
    if (!registered(v, original.request_key)) throw Error("unknown");
    setReceipt(v);
    setProfile(empty);
  }
  async function recover(key: RegistrationKey) {
    const v = await post("register-receipt", key);
    if (!live.current) return;
    if (registered(v, key.request_key)) {
      setReceipt(v);
      setProfile(empty);
      setRetry(null);
      return;
    }
    if (
      !v ||
      typeof v !== "object" ||
      !("recorded" in v) ||
      v.recorded !== false
    )
      throw Error("unknown");
    setRetry(key);
    setOffer(null);
    setDraft(key.request_key);
  }
  function finish(book: boolean) {
    if (receipt) localStorage.removeItem(prefix + receipt.request_key);
    setPending(stored());
    setOffer(null);
    setProfile(empty);
    setRetry(null);
    setReceipt(null);
    setActive(false);
    if (book && receipt) select(receipt.customer_id);
  }
  return (
    <section aria-label="Customer registration">
      {error && <p role="alert">{error}</p>}
      {!active ? (
        <button onClick={() => void run(async () => begin())}>
          Register new customer
        </button>
      ) : (
        <>
          {receipt ? (
            <>
              <h2>Customer registered</h2>
              <p>
                Customer reference <strong>{receipt.customer_id}</strong>
              </p>
              <p>
                Registration is complete. Booking requires a separate
                confirmation.
              </p>
              {canBook && (
                <button onClick={() => void run(async () => finish(true))}>
                  Continue to booking
                </button>
              )}{" "}
              <button onClick={() => void run(async () => finish(false))}>
                Finish registration
              </button>
            </>
          ) : pending.length > 0 && !retry ? (
            <>
              <h2>Recover customer registration</h2>
              {pending.map((k) => (
                <div key={k.request_key}>
                  <span>Registration {k.request_key.slice(-8)} </span>
                  <button
                    disabled={busy}
                    onClick={() => void run(() => recover(k))}
                  >
                    Check registration receipt
                  </button>
                </div>
              ))}
            </>
          ) : offer ? (
            <>
              <h2>Review customer registration</h2>
              <dl>
                {fields.map(([k, label]) => (
                  <div key={k}>
                    <dt>{label}</dt>
                    <dd>{offer.profile[k] ?? "Not supplied"}</dd>
                  </div>
                ))}
              </dl>
              <h3>Possible matches</h3>
              {offer.matches === null ? (
                <p>Your role cannot view existing Customer profiles.</p>
              ) : offer.matches.length === 0 ? (
                <p>No matching profiles found in this business.</p>
              ) : (
                <>
                  <p>
                    Shared names or contact details may belong to different
                    people.
                  </p>
                  <ul>
                    {offer.matches.map((m) => (
                      <li key={m.id}>
                        <strong>{m.label}</strong> · {m.id}
                        {m.phone_suffix && " · phone ending " + m.phone_suffix}
                        <br />
                        {[
                          m.name_match && "Same name",
                          m.phone_match && "Shared telephone",
                          m.email_match && "Shared email",
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        {canBook && !retry && (
                          <button disabled={busy} onClick={() => select(m.id)}>
                            Use this existing customer
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                  {cursor && (
                    <button
                      disabled={busy}
                      onClick={() => void run(() => review(cursor))}
                    >
                      More matches
                    </button>
                  )}
                </>
              )}
              <button disabled={busy} onClick={() => void run(commit)}>
                Confirm distinct customer registration
              </button>{" "}
              <button disabled={busy} onClick={() => setOffer(null)}>
                Edit details
              </button>
            </>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(() => review());
              }}
            >
              <h2>
                {retry
                  ? "Re-enter the original registration"
                  : "Register customer"}
              </h2>
              {retry && (
                <p>
                  No receipt was found. Re-enter the original details and review
                  them before retrying this registration.
                </p>
              )}
              {fields.map(([k, label]) => (
                <label key={k}>
                  {label}
                  <input
                    required={k === "given_name" || k === "surname"}
                    type={
                      k === "email"
                        ? "email"
                        : k === "telephone"
                          ? "tel"
                          : "text"
                    }
                    maxLength={
                      k === "email" ? 254 : k === "telephone" ? 40 : 80
                    }
                    autoComplete="off"
                    disabled={busy}
                    value={profile[k] ?? ""}
                    onChange={(e) =>
                      setProfile({ ...profile, [k]: e.target.value })
                    }
                  />
                </label>
              ))}
              <button disabled={busy}>Review registration</button>
            </form>
          )}
          {busy && <p role="status">Checking registration…</p>}
          {!receipt && !pending.length && (
            <button
              disabled={busy}
              onClick={() => {
                setOffer(null);
                setProfile(empty);
                setActive(false);
              }}
            >
              Cancel registration
            </button>
          )}{" "}
          <a href={workspacePath(tenant)}>Exit to workspace</a>
        </>
      )}
    </section>
  );
}
