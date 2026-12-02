import { useEffect, useRef, useState } from "react";
import {
  channels,
  decision,
  matrix,
  purposes,
  recorded,
  routeLabel,
  sameRoutes,
  type Configuration,
  type Decision,
  type Review,
} from "../../lib/capture-policy";
import { useWorkspaceRequest } from "./workspace-request";

const messages: Record<string, string> = {
  access_denied: "Your authority to manage capture policies has changed.",
  stale_revision:
    "Another manager changed these settings. Review the current revision.",
  request_conflict: "The request differs from its original review.",
  unchanged_routes: "The selected routes are already current.",
  storage:
    "Recovery storage is unavailable. Restore it before confirming a change.",
};
export function CapturePolicies({
  subject,
  tenant,
}: {
  subject: string;
  tenant: string;
}) {
  const request = useWorkspaceRequest(),
    prefix = "reserve.capture." + subject + "." + tenant + ".";
  const [config, setConfig] = useState<Configuration | null>(null),
    [routes, setRoutes] = useState<string[]>([]);
  const [offer, setOffer] = useState<(Review & { request_key: string }) | null>(
    null,
  );
  const [pending, setPending] = useState<Decision | null>(null),
    [busy, setBusy] = useState(false),
    [notice, setNotice] = useState("");
  const live = useRef(false),
    lock = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  async function post<T>(op: string, data: object): Promise<T> {
    const res = await request(
      "/api/workspace/tenants/" + tenant + "/capture-policies/" + op,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
      },
    );
    if (!res.ok) {
      const e = await res.json<{ error?: string }>();
      throw Error(e.error ?? "unconfirmed");
    }
    return res.json<T>();
  }
  function restore() {
    const key = Object.keys(localStorage)
      .sort()
      .find((k) => k.startsWith(prefix));
    if (!key) {
      setPending(null);
      return;
    }
    const saved: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    if (!decision(saved) || key !== prefix + saved.request_key)
      throw Error("storage");
    setPending(saved);
  }
  async function refresh() {
    const current = await post<Configuration>("configuration", {});
    if (live.current) {
      try {
        restore();
      } catch {
        setConfig(null);
        throw Error("storage");
      }
      setConfig(current);
      setRoutes(current.approved);
      setOffer(null);
    }
  }
  async function run(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setNotice("");
    try {
      await fn();
    } catch (error) {
      if (live.current) {
        const code = (error as Error).message;
        if (code === "access_denied") {
          setConfig(null);
          setOffer(null);
          setPending(null);
        }
        if (code === "stale_revision") {
          setOffer(null);
          try {
            await refresh();
          } catch {
            if (live.current) setConfig(null);
          }
        }
        if (live.current)
          setNotice(
            messages[code] ??
              "The response could not be verified. Reopen the settings or check the saved request.",
          );
      }
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  }
  async function review() {
    if (!config) return;
    const key = crypto.randomUUID();
    const result = await post<Review>("review", {
      expected: config.revision,
      routes,
      request_key: key,
    });
    if (live.current) setOffer({ ...result, request_key: key });
  }
  async function resolveAttempt(d: Decision, mode: "receipt" | "commit") {
    let result: unknown;
    try {
      result = await post(mode, d);
    } catch (error) {
      if (
        live.current &&
        mode === "commit" &&
        (error as Error).message === "stale_revision"
      ) {
        // The database checks this exact receipt before rejecting its stale revision.
        localStorage.removeItem(prefix + d.request_key);
        setPending(null);
      }
      throw error;
    }
    if (!live.current) return;
    if (!recorded(result, d)) {
      setNotice("No receipt yet. Retry the original confirmed request.");
      return;
    }
    localStorage.removeItem(prefix + d.request_key);
    setPending(null);
    setOffer(null);
    await refresh();
    if (live.current)
      setNotice("Saved capture policies at revision " + (d.expected + 1) + ".");
  }
  async function confirm() {
    if (!offer) return;
    const d = {
      routes: offer.proposed,
      expected: offer.revision,
      request_key: offer.request_key,
      review: offer.review,
    };
    try {
      localStorage.setItem(prefix + d.request_key, JSON.stringify(d));
    } catch {
      throw Error("storage");
    }
    setPending(d);
    setOffer(null);
    await resolveAttempt(d, "commit");
  }
  const state = (list: string[], r: string) =>
    list.includes(r) ? "Approved" : "Denied";
  return (
    <section
      aria-labelledby="capture-policy-title"
      className="capture-settings"
    >
      <h2 id="capture-policy-title">Assisted capture policies</h2>
      <p>
        Choose how an operator may record a Customer’s own response. The
        Customer must still respond to the specific wording.
      </p>
      <p role="status">{notice}</p>
      {!config ? (
        <button type="button" disabled={busy} onClick={() => run(refresh)}>
          Open capture policies
        </button>
      ) : (
        <>
          <p>Configuration revision {config.revision}</p>
          {pending ? (
            <div>
              <h3>Recover confirmed change</h3>
              <p>
                Check the receipt or retry with the same changes and request
                key.
              </p>
              <button
                disabled={busy}
                onClick={() => run(() => resolveAttempt(pending, "receipt"))}
              >
                Check policy receipt
              </button>{" "}
              <button
                disabled={busy}
                onClick={() => run(() => resolveAttempt(pending, "commit"))}
              >
                Retry confirmed change
              </button>
            </div>
          ) : offer ? (
            <div>
              <h3>Review capture policy changes</h3>
              <table>
                <thead>
                  <tr>
                    <th scope="col">Route</th>
                    <th scope="col">Current</th>
                    <th scope="col">Proposed</th>
                  </tr>
                </thead>
                <tbody>
                  {matrix.map((r) => (
                    <tr key={r}>
                      <th scope="row">{routeLabel(r)}</th>
                      <td>{state(offer.previous, r)}</td>
                      <td>{state(offer.proposed, r)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button disabled={busy} onClick={() => run(confirm)}>
                Confirm policy changes
              </button>{" "}
              <button
                disabled={busy}
                onClick={() => {
                  setOffer(null);
                  setRoutes(config.approved);
                }}
              >
                Discard policy changes
              </button>
            </div>
          ) : (
            <>
              <fieldset disabled={busy}>
                <legend>Approved capture channels</legend>
                {Object.entries(purposes).map(([p, label]) => (
                  <fieldset key={p}>
                    <legend>{label}</legend>
                    {Object.entries(channels).map(([c, name]) => {
                      const r = p + "." + c;
                      return (
                        <label key={r}>
                          <input
                            type="checkbox"
                            aria-label={label + " · " + name}
                            checked={routes.includes(r)}
                            onChange={(e) =>
                              setRoutes(
                                e.target.checked
                                  ? [...routes, r].sort()
                                  : routes.filter((v) => v !== r),
                              )
                            }
                          />
                          {name}
                        </label>
                      );
                    })}
                  </fieldset>
                ))}
              </fieldset>
              <button
                disabled={busy || sameRoutes(routes, config.approved)}
                onClick={() => run(review)}
              >
                Review policy changes
              </button>{" "}
              <button
                disabled={busy || sameRoutes(routes, config.approved)}
                onClick={() => setRoutes(config.approved)}
              >
                Discard policy changes
              </button>
            </>
          )}
          <h3>Recent capture policy decisions</h3>
          {config.history.length === 0 ? (
            <p>No recorded management decisions.</p>
          ) : (
            <ol>
              {config.history.map((h) => (
                <li key={h.revision}>
                  Revision {h.previous_revision} → {h.revision} ·{" "}
                  <time dateTime={h.decided_at}>
                    {new Date(h.decided_at).toLocaleString()}
                  </time>
                  <p>
                    Operator {h.actor_user_id} · Membership {h.membership_id}
                  </p>
                  {matrix
                    .filter(
                      (r) =>
                        h.previous_routes.includes(r) !==
                        h.resulting_routes.includes(r),
                    )
                    .map((r) => (
                      <div key={r}>
                        {routeLabel(r)} · {state(h.resulting_routes, r)}
                      </div>
                    ))}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  );
}
