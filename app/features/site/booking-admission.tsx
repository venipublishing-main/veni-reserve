import { useEffect, useRef, useState } from "react";
import {
  decision,
  effective,
  modes,
  recorded,
  same,
  type Config,
  type Decision,
  type Mode,
  type Review,
  type Setting,
} from "../../lib/booking-admission";
import { useWorkspaceRequest } from "./workspace-request";

const messages: Record<string, string> = {
  stale_revision:
    "Another manager changed admission. Review the current settings.",
  unchanged_policy: "The proposed policy is already current.",
  set_default_first:
    "Save a business default before adding a Service override.",
  request_conflict: "This request differs from its original review.",
  service_unavailable: "This Service is unavailable.",
  storage: "Restore access to recovery storage before saving.",
  access_denied: "Your authority to manage booking admission has changed.",
};
function describe(s: Setting) {
  const label = s.mode === null ? "Inherit business default" : modes[s.mode];
  return "suspended" in s
    ? label + " · Public submission " + (s.suspended ? "suspended" : "enabled")
    : label;
}
export function BookingAdmission({
  tenant,
  subject,
}: {
  tenant: string;
  subject: string;
}) {
  const request = useWorkspaceRequest(),
    live = useRef(false),
    lock = useRef(false);
  const prefix = "reserve.admission." + subject + "." + tenant + ".";
  const [cfg, setCfg] = useState<Config | null>(null),
    [selection, setSelection] = useState(""),
    [draft, setDraft] = useState<Setting | null>(null),
    [offer, setOffer] = useState<(Review & { request_key: string }) | null>(
      null,
    ),
    [pending, setPending] = useState<Decision | null>(null),
    [notice, setNotice] = useState(""),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  async function post<T>(op: string, data: object) {
    const r = await request(
      "/api/workspace/tenants/" + tenant + "/admission/" + op,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
    );
    if (!r.ok) {
      const e = await r.json<{ error?: string }>();
      throw Error(e.error ?? "unconfirmed");
    }
    return r.json<T>();
  }
  function original(c: Config, id: string): Setting {
    return id
      ? {
          service: id,
          mode: c.services.find((s) => s.id === id)?.override ?? null,
        }
      : { mode: c.business.default_mode, suspended: c.business.suspended };
  }
  function choose(c: Config, id: string) {
    setSelection(id);
    setDraft(original(c, id));
    setOffer(null);
  }
  async function refresh(after_service: string | null = null) {
    const c = await post<Config>("configuration", { after_service });
    if (!live.current) return;
    let d: Decision | null = null;
    try {
      const k = Object.keys(localStorage)
        .sort()
        .find((x) => x.startsWith(prefix));
      if (k) {
        const item: unknown = JSON.parse(localStorage.getItem(k) ?? "null");
        if (!decision(item) || k !== prefix + item.request_key) throw Error();
        d = item;
      }
    } catch {
      setCfg(null);
      throw Error("storage");
    }
    setCfg(c);
    setPending(d);
    choose(c, "");
  }
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      await fn();
    } catch (e) {
      if (live.current) {
        const code = (e as Error).message;
        if (code === "access_denied") {
          setCfg(null);
          setDraft(null);
          setOffer(null);
        }
        if (code === "stale_revision") {
          try {
            await refresh();
          } catch {
            if (live.current) setCfg(null);
          }
        }
        if (live.current)
          setNotice(
            messages[code] ??
              "The response could not be verified. Check the original request before retrying.",
          );
      }
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function review() {
    if (!cfg || !draft) return;
    const key = crypto.randomUUID(),
      v = await post<Review>("review", {
        expected: cfg.business.revision,
        request_key: key,
        proposal: draft,
      });
    if (live.current) setOffer({ ...v, request_key: key });
  }
  async function reconcile(d: Decision, op: "receipt" | "commit") {
    let result: unknown;
    try {
      result = await post(op, d);
    } catch (e) {
      if (
        live.current &&
        op === "commit" &&
        (e as Error).message === "stale_revision"
      ) {
        localStorage.removeItem(prefix + d.request_key);
        setPending(null);
      }
      throw e;
    }
    if (!live.current) return;
    if (!recorded(result, d)) {
      setNotice("No receipt yet. Retry the original confirmed request.");
      return;
    }
    localStorage.removeItem(prefix + d.request_key);
    setPending(null);
    await refresh();
    if (live.current)
      setNotice(
        "Saved booking admission at revision " + (d.expected + 1) + ".",
      );
  }
  async function confirm() {
    if (!offer) return;
    const d = {
      expected: offer.revision,
      request_key: offer.request_key,
      proposal: offer.proposed,
      review: offer.review,
    };
    try {
      localStorage.setItem(prefix + d.request_key, JSON.stringify(d));
    } catch {
      throw Error("storage");
    }
    setPending(d);
    setOffer(null);
    await reconcile(d, "commit");
  }
  const name = (id: string) =>
    cfg?.services.find((s) => s.id === id)?.name ?? id;
  const modeOptions = Object.entries(modes).map(([v, label]) => (
    <option key={v} value={v}>
      {label}
    </option>
  ));
  return (
    <section className="admission-settings" aria-labelledby="admission-title">
      <h2 id="admission-title">Booking admission</h2>
      <p>
        Instant booking permits eligible public bookings. Approval required will
        use a request queue. Public requests are not yet accepted. Staff only
        directs customers to the practice.
      </p>
      <p role="status">{notice}</p>
      {!cfg || !draft ? (
        <button disabled={busy} onClick={() => run(() => refresh())}>
          Open booking admission
        </button>
      ) : (
        <>
          <p>
            Admission revision {cfg.business.revision} ·{" "}
            {cfg.business.revision === 0
              ? "Unconfigured · Staff only"
              : effective(
                  cfg.business.default_mode,
                  null,
                  cfg.business.suspended,
                )}
          </p>
          {pending ? (
            <>
              <h3>Recover admission change</h3>
              <button
                disabled={busy}
                onClick={() => run(() => reconcile(pending, "receipt"))}
              >
                Check admission receipt
              </button>
              <button
                disabled={busy}
                onClick={() => run(() => reconcile(pending, "commit"))}
              >
                Retry confirmed admission change
              </button>
            </>
          ) : offer ? (
            <>
              <h3>Review booking admission</h3>
              <p>
                {"service" in offer.proposed
                  ? name(offer.proposed.service)
                  : "Business default"}
              </p>
              <dl>
                <dt>Current</dt>
                <dd>{describe(offer.previous)}</dd>
                <dt>Proposed</dt>
                <dd>{describe(offer.proposed)}</dd>
              </dl>
              <p>
                Effective public admission after confirmation:{" "}
                {effective(
                  "suspended" in offer.proposed
                    ? offer.proposed.mode
                    : cfg.business.default_mode,
                  "service" in offer.proposed ? offer.proposed.mode : null,
                  "suspended" in offer.proposed
                    ? offer.proposed.suspended
                    : cfg.business.suspended,
                )}
              </p>
              <button disabled={busy} onClick={() => run(confirm)}>
                Confirm admission change
              </button>
              <button disabled={busy} onClick={() => choose(cfg, selection)}>
                Discard admission change
              </button>
            </>
          ) : (
            <fieldset disabled={busy}>
              <legend>Public submissions</legend>
              <label>
                Admission applies to{" "}
                <select
                  value={selection}
                  onChange={(e) => choose(cfg, e.target.value)}
                >
                  <option value="">Business default</option>
                  {cfg.services.map((s) => (
                    <option value={s.id} key={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </label>
              {cfg.more && (
                <button
                  onClick={() => run(() => refresh(cfg.services.at(-1)!.id))}
                >
                  Next services
                </button>
              )}
              <button onClick={() => run(() => refresh())}>
                Refresh service list
              </button>
              <label>
                Admission mode{" "}
                <select
                  value={draft.mode ?? ""}
                  onChange={(e) =>
                    setDraft(
                      "service" in draft
                        ? { ...draft, mode: (e.target.value as Mode) || null }
                        : { ...draft, mode: e.target.value as Mode },
                    )
                  }
                >
                  {"service" in draft && (
                    <option value="">Inherit business default</option>
                  )}
                  {modeOptions}
                </select>
              </label>
              {"suspended" in draft && (
                <label>
                  <input
                    type="checkbox"
                    checked={draft.suspended}
                    onChange={(e) =>
                      setDraft({ ...draft, suspended: e.target.checked })
                    }
                  />
                  Suspend all public submissions
                </label>
              )}
              <p>
                Current effective mode ·{" "}
                {effective(
                  cfg.business.default_mode,
                  selection
                    ? (cfg.services.find((s) => s.id === selection)?.override ??
                        null)
                    : null,
                  cfg.business.suspended,
                )}
              </p>
              <button
                disabled={
                  cfg.business.revision > 0 &&
                  same(draft, original(cfg, selection))
                }
                onClick={() => run(review)}
              >
                Review admission change
              </button>
              <button onClick={() => choose(cfg, selection)}>
                Discard admission change
              </button>
            </fieldset>
          )}
          <h3>Recent admission decisions</h3>
          {cfg.history.length === 0 ? (
            <p>No recorded admission decisions.</p>
          ) : (
            <ol>
              {cfg.history.map((h) => (
                <li key={h.revision}>
                  Revision {h.revision} ·{" "}
                  {h.service_id ? name(h.service_id) : "Business default"} ·{" "}
                  {describe(h.previous)} →{" "}
                  {describe(
                    h.service_id
                      ? { service: h.service_id, mode: h.service_mode }
                      : { mode: h.default_mode, suspended: h.suspended },
                  )}
                  <p>
                    Operator {h.actor_user_id} · Membership {h.membership_id} ·{" "}
                    <time dateTime={h.decided_at}>
                      {new Date(h.decided_at).toLocaleString()}
                    </time>
                  </p>
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
