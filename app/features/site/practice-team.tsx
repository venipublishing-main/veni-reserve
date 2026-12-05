import { useRef, useState } from "react";
import { useWorkspaceRequest } from "./workspace-request";
import type { StaffList } from "../../lib/staff";

type Member = {
  member: string;
  user: string;
  role: string;
  status: string;
  email: string | null;
};
type Directory = {
  members: Member[];
  pending: { id: string; email: string; expires: string }[];
};
const field = "block w-full rounded border p-2",
  btn = "rounded border px-3 py-2";
function useTeamRequest() {
  const request = useWorkspaceRequest();
  return async function send<T>(
    path: string,
    body?: object,
    method = body ? "POST" : "GET",
  ): Promise<T> {
    const res = await request(path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok)
      throw Error(
        res.status === 403
          ? "Access denied. Check the account, invitation and current permissions."
          : res.status === 409
            ? "The record changed. Reload and review the current state."
            : "Result unconfirmed. Reload before making another decision.",
      );
    return res.json();
  };
}
export function JoinPractice() {
  const call = useTeamRequest(),
    [code, setCode] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  return (
    <details className="my-4">
      <summary>Join a practice</summary>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          try {
            const res = await call<{ tenant_id: string }>(
              "/api/workspace/join-practice",
              { code },
            );
            window.location.assign(
              "/app/tenants/" + res.tenant_id + "/overview",
            );
          } catch (err) {
            setMessage((err as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Private invitation code
          <input
            className={field}
            type="password"
            required
            autoComplete="off"
            value={code}
            onChange={(e) => setCode(e.target.value.trim())}
          />
        </label>
        <button disabled={busy} className={btn}>
          Accept practice invitation
        </button>
        <p role="status">{message}</p>
      </form>
    </details>
  );
}
export function PracticeTeam({ tenant }: { tenant: string }) {
  const send = useTeamRequest(),
    base = "/api/workspace/tenants/" + tenant + "/";
  const [directory, setDirectory] = useState<Directory>(),
    [staff, setStaff] = useState<StaffList["staff"]>([]);
  const [email, setEmail] = useState(""),
    [role, setRole] = useState("reception"),
    [invite, setInvite] = useState("");
  const [returning, setReturning] = useState("");
  const [recipient, setRecipient] = useState(""),
    [practitioner, setPractitioner] = useState(""),
    [link, setLink] = useState<string | null | undefined>();
  const [confirm, setConfirm] = useState<{
    action: string;
    id: string;
    label: string;
  } | null>(null);
  const [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false),
    lock = useRef(false);
  const pending = useRef<{
    email: string;
    role: string;
    returning: string;
    code: string;
    key: string;
  } | null>(null);
  const decision = useRef<string | null>(null);
  const team = <T,>(action: string, args: object = {}) =>
    send<T>(base + "practice/team", {
      action,
      member: null,
      email: null,
      role_code: null,
      code: null,
      request_key: null,
      ...args,
    });
  async function refresh() {
    const [d, s] = await Promise.all([
      team<Directory>("list"),
      send<StaffList>(base + "staff"),
    ]);
    setDirectory(d);
    setStaff(s.staff);
  }
  async function run(fn: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      setMessage(await fn());
    } catch (e) {
      setMessage((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  const pair = { staff: practitioner, member_user: recipient };
  return (
    <section className="my-4 rounded border p-4">
      <h2>Practice team</h2>
      <fieldset disabled={busy} className="grid gap-3">
        <button
          className={btn}
          onClick={() =>
            run(async () => {
              await refresh();
              return "Practice team loaded.";
            })
          }
        >
          Load practice team
        </button>
        {directory && (
          <>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void run(async () => {
                  if (
                    !pending.current ||
                    pending.current.email !== email || pending.current.returning !== returning ||
                    pending.current.role !== role
                  )
                    pending.current = {
                      email,
                      role, returning,
                      code: Array.from(
                        crypto.getRandomValues(new Uint8Array(32)),
                        (v) => v.toString(16).padStart(2, "0"),
                      ).join(""),
                      key: crypto.randomUUID(),
                    };
                  const p = pending.current;
                  await team(returning ? "reinstate" : "invite", {
                    member: returning || null,
                    email,
                    role_code: role,
                    code: p.code,
                    request_key: p.key,
                  });
                  setInvite(p.code);
                  pending.current = null;
                  await refresh();
                  return "Invitation issued. Share the code privately with the named recipient.";
                });
              }}
            >
              <label>Member access
                <select className={field} value={returning} onChange={e=>{
                  const member = directory.members.find(m=>m.member===e.target.value);
                  setReturning(e.target.value); setEmail(member?.email??""); setRole(member?.role??"reception"); setInvite("");
                }}>
                  <option value="">Invite a new member</option>
                  {directory.members.filter(m=>m.status==="REVOKED" && ["staff","reception"].includes(m.role)).map(m=>
                    <option key={m.member} value={m.member}>Reinstate {m.email??m.member}</option>)}
                </select>
              </label>
              <p>To correct a role, withdraw the current access, then invite the same member back with the correct role. They must sign in to accept. Verify any practitioner link again.</p>
              <label>
                Account email
                <input
                  className={field}
                  type="email"
                  required
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setInvite("");
                  }}
                />
              </label>
              <label>
                Practice role
                <select
                  className={field}
                  value={role}
                  onChange={(e) => setRole(e.target.value)}
                >
                  <option value="reception">Reception</option>
                  <option value="staff">Assigned practitioner</option>
                </select>
              </label>
              <button className={btn}>{returning ? "Issue reinstatement invitation" : "Issue invitation"}</button>
            </form>
            {invite && (
              <label>
                Private invitation code
                <input
                  className={field}
                  readOnly
                  value={invite}
                  onFocus={(e) => e.target.select()}
                />
                <button className={btn} onClick={() => setInvite("")}>
                  Hide code
                </button>
              </label>
            )}
            {directory.pending.map((i) => (
              <p key={i.id}>
                {i.email} · expires {new Date(i.expires).toLocaleDateString()}{" "}
                <button
                  className={btn}
                  onClick={() =>
                    setConfirm({
                      action: "withdraw-invite",
                      id: i.id,
                      label: i.email,
                    })
                  }
                >
                  Review invitation withdrawal
                </button>
              </p>
            ))}
            {directory.members.map((m) => (
              <p key={m.member + m.role}>
                {m.email ?? m.role} · {m.role} · {m.status}{" "}
                {m.status === "ACTIVE" &&
                  ["reception", "staff"].includes(m.role) && (
                    <button
                      className={btn}
                      onClick={() =>
                        setConfirm({
                          action: "withdraw-member",
                          id: m.member,
                          label: m.email ?? m.role,
                        })
                      }
                    >
                      Review access withdrawal
                    </button>
                  )}
              </p>
            ))}
            {confirm && (
              <div>
                Withdraw {confirm.label}?{" "}
                <button
                  className={btn}
                  onClick={() =>
                    run(async () => {
                      await team(confirm.action, {
                        member: confirm.id,
                        request_key: crypto.randomUUID(),
                      });
                      setConfirm(null);
                      setLink(undefined);
                      await refresh();
                      return "Withdrawal recorded.";
                    })
                  }
                >
                  Confirm withdrawal
                </button>{" "}
                <button className={btn} onClick={() => setConfirm(null)}>
                  Keep access
                </button>
              </div>
            )}
            <h3>Verify practitioner identity</h3>
            <label>
              Practice member
              <select
                className={field}
                value={recipient}
                onChange={(e) => {
                  setRecipient(e.target.value);
                  setLink(undefined);
                  decision.current = null;
                }}
              >
                <option value="">Choose member</option>
                {directory.members
                  .filter((m) => m.status === "ACTIVE" && m.role === "staff")
                  .map((m) => (
                    <option key={m.member} value={m.user}>
                      {m.email ?? m.user}
                    </option>
                  ))}
              </select>
            </label>
            <label>
              Staff record
              <select
                className={field}
                value={practitioner}
                onChange={(e) => {
                  setPractitioner(e.target.value);
                  setLink(undefined);
                  decision.current = null;
                }}
              >
                <option value="">Choose staff record</option>
                {staff
                  .filter((s) => s.status === "ACTIVE")
                  .map((s) => (
                    <option key={s.staff_id} value={s.staff_id}>
                      {s.name}
                    </option>
                  ))}
              </select>
            </label>
            <button
              className={btn}
              disabled={!recipient || !practitioner}
              onClick={() =>
                run(async () => {
                  const r = await send<{ link: string | null }>(
                    base + "staff-link?" + new URLSearchParams(pair),
                  );
                  setLink(r.link);
                  return r.link
                    ? "Current link found."
                    : "No current link for this pair.";
                })
              }
            >
              Check selected pair
            </button>
            {link === null && (
              <button
                className={btn}
                onClick={() =>
                  run(async () => {
                    decision.current ??= crypto.randomUUID();
                    const r = await send<{ creation_key: string }>(
                      base + "staff-link",
                      { ...pair, decision_key: decision.current },
                    );
                    const made = await send<{ link: string }>(
                      base + "staff-link",
                      {
                        ...pair,
                        revoke_link: false,
                        expected_link: null,
                        creation_key: r.creation_key,
                      },
                      "PUT",
                    );
                    setLink(made.link);
                    decision.current = null;
                    return "Practitioner identity link verified.";
                  })
                }
              >
                Confirm verified identity and link
              </button>
            )}
            {link && (
              <button
                className={btn}
                onClick={() =>
                  run(async () => {
                    await send(
                      base + "staff-link",
                      { ...pair, expected_link: link, revoke_link: true },
                      "PUT",
                    );
                    setLink(null);
                    decision.current = null;
                    return "Identity link withdrawn.";
                  })
                }
              >
                Withdraw this identity link
              </button>
            )}
          </>
        )}
      </fieldset>
      <p role="status">{message}</p>
    </section>
  );
}
