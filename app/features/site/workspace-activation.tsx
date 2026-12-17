import { useCallback, useEffect, useRef, useState } from "react";
import { useWorkspaceRequest } from "./workspace-request";
import { tenantIdPattern, workspacePath } from "../../lib/workspace-context";

const instructions = {
  owner_only:
    "A current business owner can manage private workspace activation.",
  draft: "Request verification of your organisation to begin.",
  verification:
    "Your organisation is awaiting independent verification. You can return here to check its progress.",
  review:
    "Your organisation is verified. Commercial is reviewing the pilot application.",
  consumption:
    "Commercial has approved your application. A separate authorised operator must issue the entitlement.",
  eligible:
    "Your pilot is eligible. Activate the private workspace to configure reception.",
  configuration:
    "Configure your location, services, practitioners, hours and capacity requirements. Invite two reception employees, then select them below.",
  open: "Your staff-only reception is open.",
  declined: "Your application was declined. You can request a new review.",
  paused_setup:
    "You withdrew before activation. Your trial has not started. Resume setup while your approval is valid.",
  closed:
    "You closed this workspace. Original booking receipts remain available to authorised staff. You can request another place while your entitlement is valid.",
  withdrawn: "You withdrew this application. Reception is closed.",
  suspended:
    "Commercial has suspended workspace access. Your saved records are retained.",
  revoked:
    "Commercial has revoked workspace access. Your saved records are retained.",
  offer_unavailable:
    "The pilot offer is unavailable or has expired. Your saved application is retained.",
  ineligible:
    "Workspace eligibility has ended or its verified business relationship has changed.",
} as const;
type Choice = { id: string; label: string };
type Status = {
  phase: keyof typeof instructions;
  organisation_name: string | null;
  business_timezone?: string | null;
  trial_expires_at?: string | null;
  accounts: Choice[];
  seats: Choice[];
};
export function trialDeadline(instant: string, zone: string) {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    day: "2-digit",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
    timeZoneName: "longOffset",
  });
  // Keep PostgreSQL's exact fractional second, including microseconds.
  const fraction = instant.match(/T\d{2}:\d{2}:\d{2}(\.\d+)[Z+-]/)?.[1] ?? "";
  return (
    formatter
      .formatToParts(new Date(instant))
      .map(({ type, value }) => (type === "second" ? value + fraction : value))
      .join("") +
    " (" +
    zone +
    ")"
  );
}

function validZone(value: unknown) {
  if (value == null) return true;
  if (typeof value !== "string" || !value) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export function isWorkspaceStatus(value: unknown): value is Status {
  if (!value || typeof value !== "object") return false;
  const v = value as Partial<Status>;
  return (
    typeof v.phase === "string" &&
    Object.hasOwn(instructions, v.phase) &&
    (v.organisation_name === null || typeof v.organisation_name === "string") &&
    validZone(v.business_timezone) &&
    (v.trial_expires_at == null ||
      (typeof v.trial_expires_at === "string" &&
        /(?:Z|[+-]\d{2}:\d{2})$/.test(v.trial_expires_at) &&
        Number.isFinite(Date.parse(v.trial_expires_at)))) &&
    [v.accounts, v.seats].every(
      (items) =>
        Array.isArray(items) &&
        items.every(
          (item) =>
            item &&
            tenantIdPattern.test(item.id) &&
            typeof item.label === "string",
        ),
    )
  );
}
export function WorkspaceActivation({
  tenant,
  subject,
  refreshContext,
}: {
  tenant: string;
  subject: string;
  refreshContext: () => Promise<void> | undefined;
}) {
  const request = useWorkspaceRequest();
  const [status, setStatus] = useState<Status>(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  const [label, setLabel] = useState(""),
    [account, setAccount] = useState(""),
    [first, setFirst] = useState(""),
    [second, setSecond] = useState("");
  const sending = useRef(false),
    live = useRef(true);
  const recoveryKey = "vr.private-setup." + subject + "." + tenant;
  const base = "/api/workspace/tenants/" + tenant + "/setup";
  const refresh = useCallback(async () => {
    const r = await request(base);
    if (r.status === 403) {
      if (live.current) {
        setStatus(undefined);
        setMessage(
          "A current business owner can manage private workspace activation.",
        );
      }
      return;
    }
    const value = r.ok ? await r.json() : null;
    if (!isWorkspaceStatus(value)) throw Error();
    if (live.current) {
      setStatus(value);
      setMessage("");
    }
  }, [base, request]);
  useEffect(() => {
    live.current = true;
    void refresh().catch(() => {
      if (live.current)
        setMessage(
          "Setup status is unavailable. Your saved application is retained.",
        );
    });
    return () => {
      live.current = false;
    };
  }, [refresh]);
  async function submit(action: string) {
    if (sending.current) return;
    sending.current = true;
    const body = {
      action,
      label: action === "apply" ? label.trim() : null,
      account_id: action === "apply" && account ? account : null,
      first_seat: action === "open" ? first : null,
      second_seat: action === "open" ? second : null,
    };
    setBusy(true);
    setMessage("");
    try {
      const hash = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(body)),
      );
      const fingerprint = Array.from(new Uint8Array(hash), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const prior = sessionStorage.getItem(recoveryKey)?.split(".");
      const operation =
        prior?.[0] === fingerprint && tenantIdPattern.test(prior[1])
          ? prior[1]
          : crypto.randomUUID();
      sessionStorage.setItem(recoveryKey, fingerprint + "." + operation);
      const r = await request(base, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...body, operation }),
      });
      if (!r.ok) {
        const error = await r.json().catch(() => ({}));
        const errors: Record<string, string> = {
          two_receptionists_required:
            "Select two different active reception employees.",
          operating_limits:
            "Reception supports one active location and up to five active practitioners.",
          configure_scheduling:
            "Finish the scheduling and capacity settings for each service and practitioner.",
          release_capacity:
            "All qualified reception places are in use. Your configuration is saved.",
          eligibility_required: "Current Commercial eligibility is required.",
        };
        const code =
          error &&
          typeof error === "object" &&
          "error" in error &&
          typeof error.error === "string"
            ? error.error
            : "";
        if (live.current)
          setMessage(
            errors[code] ??
              "The action could not be confirmed. Refresh the status before retrying.",
          );
        return;
      }
      const v = await r.json();
      if (!isWorkspaceStatus(v)) throw Error();
      if (action === "activate" || action === "open") await refreshContext();
      if (live.current) {
        setStatus(v);
        sessionStorage.removeItem(recoveryKey);
      }
    } catch {
      if (live.current) setMessage("Check the saved status before retrying.");
    } finally {
      sending.current = false;
      if (live.current) setBusy(false);
    }
  }
  if (status?.phase === "owner_only") return null;
  const options = (items: Choice[]) =>
    items.map((i) => (
      <option value={i.id} key={i.id}>
        {i.label}
      </option>
    ));
  return (
    <section aria-label="Private workspace activation" className="space-y-3">
      <h2>Private workspace activation</h2>
      <p>
        Named staff bookings support one location, up to five practitioners and
        two reception employees. Public booking requires separate approval.
      </p>
      {status && <p role="status">{instructions[status.phase]}</p>}
      {status?.trial_expires_at && (
        <p>
          Trial expiry and cancellation deadline. To end access early, withdraw
          before{" "}
          <time dateTime={status.trial_expires_at}>
            {trialDeadline(
              status.trial_expires_at,
              status.business_timezone ?? "UTC",
            )}
          </time>
          .
        </p>
      )}
      {status?.organisation_name && <p>{status.organisation_name}</p>}
      <fieldset disabled={busy} className="flex flex-wrap items-center gap-3">
        {status?.phase === "draft" && (
          <form
            data-collection="setup"
            className="flex flex-wrap items-center gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void submit("apply");
            }}
          >
            <label>
              Organisation name{" "}
              <input
                required
                maxLength={120}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </label>
            {!!status.accounts.length && (
              <label>
                Organisation to associate{" "}
                <select
                  value={account}
                  onChange={(e) => setAccount(e.target.value)}
                >
                  <option value="">Register a new organisation</option>
                  {options(status.accounts)}
                </select>
              </label>
            )}
            <button>Request organisation verification</button>
          </form>
        )}
        {status?.phase === "eligible" && (
          <button onClick={() => void submit("activate")}>
            Activate private workspace
          </button>
        )}
        {status?.phase === "configuration" && (
          <>
            <p>
              <a href={workspacePath(tenant, "settings")}>
                Business and scheduling settings
              </a>{" "}
              ·{" "}
              <a href={workspacePath(tenant, "staff")}>Staff and invitations</a>{" "}
              · <a href={workspacePath(tenant, "services")}>Services</a> ·{" "}
              <a href={workspacePath(tenant, "locations")}>Locations</a>
            </p>
            <label>
              First reception employee{" "}
              <select value={first} onChange={(e) => setFirst(e.target.value)}>
                <option value="">Select an employee</option>
                {options(status.seats)}
              </select>
            </label>
            <label>
              Second reception employee{" "}
              <select
                value={second}
                onChange={(e) => setSecond(e.target.value)}
              >
                <option value="">Select an employee</option>
                {options(status.seats.filter((s) => s.id !== first))}
              </select>
            </label>
            <button
              disabled={!first || !second || first === second}
              onClick={() => void submit("open")}
            >
              Open staff-only reception
            </button>
          </>
        )}
        {status?.phase === "open" && (
          <a href={workspacePath(tenant, "today")}>Open today’s agenda</a>
        )}
        {status &&
          ![
            "draft",
            "paused_setup",
            "closed",
            "withdrawn",
            "revoked",
            "declined",
          ].includes(status.phase) && (
            <button onClick={() => void submit("withdraw")}>
              Withdraw application and close reception
            </button>
          )}
        {status && ["closed", "paused_setup"].includes(status.phase) && (
          <button onClick={() => void submit("return")}>
            {status.phase === "closed"
              ? "Request a reception place"
              : "Resume approved setup"}
          </button>
        )}
        {status &&
          ["withdrawn", "declined", "revoked"].includes(status.phase) && (
            <button onClick={() => void submit("resubmit")}>
              {status.phase === "revoked"
                ? "Request replacement review"
                : "Request another review"}
            </button>
          )}
        <button
          onClick={() =>
            void refresh().catch(() =>
              setMessage("Status could not be verified. Try again."),
            )
          }
        >
          Refresh setup status
        </button>
      </fieldset>
      {message && <p role="alert">{message}</p>}
    </section>
  );
}
