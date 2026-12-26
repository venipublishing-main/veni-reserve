import { SeriesRecovery } from "./appointment-series";
import { WorkspaceActivation } from "./workspace-activation";
import { PracticeTeam, JoinPractice } from "./practice-team";
import { PracticeConfiguration } from "./practice-configuration";
import {ReceptionRequests} from "./reception-requests";
import {BookingAdmission} from "./booking-admission";
import { CapturePolicies } from "./capture-policies";
import {CustomerContacts} from "./customer-contacts";
import { useEffect, useRef, useState } from "react";
import {
  destinations,
  permitted,
  tenantName,
  workspacePath,
  type WorkspaceContext,
} from "../../lib/workspace-context";
import { WorkspaceRequest } from "./workspace-request";
import { Bootstrap, WorkspaceEditor } from "./workspace-editors";
import { useWorkspaceDocument } from "./use-workspace-document";
import { OperationalCalendar } from "./operational-calendar";
import { AppointmentDetail } from "./appointment-detail";
import { CreateAppointment } from "./create-appointment";
import { TodayAgenda } from "./today-agenda";
import "./workspace.css";

export function WorkspaceShell({
  context: initialContext,
  subject,
  page,
  appointment,
}: {
  context: WorkspaceContext;
  subject: string;
  page: string;
  appointment?: string | null;
}) {
  const [context, setContext] = useState(initialContext);
  const tenant = context.selected,
    guard = useWorkspaceDocument(initialContext, subject, setContext),
    [drawer, setDrawer] = useState(false);
  const [ready, setReady] = useState(false);
  useEffect(() => setReady(true), []);
  const navigation = useRef<HTMLElement>(null),
    opener = useRef<HTMLButtonElement | null>(null);
  function toggle(button: HTMLButtonElement) {
    opener.current = button;
    setDrawer(!drawer);
  }
  useEffect(() => {
    if (drawer) navigation.current?.querySelector<HTMLElement>("a")?.focus();
  }, [drawer]);
  const [creating, setCreating] = useState(false);
  const scoped = tenant ? destinations.filter((d) => permitted(tenant, d)) : [],
    current = scoped.find((d) => d.id === page);
  const label = (id: string, name: string) =>
    id === "booking" && !tenant?.capabilities.includes("appointments.create") ? "Register customer" : id === "staff" ? (tenant?.staffPlural ?? name) : name;
  const restricted =
    tenant && ["SUSPENDED", "ARCHIVED"].includes(tenant.status);
  const title =
    page === "detail"
      ? "Appointment"
      : current
        ? label(current.id, current.label)
        : tenant
          ? "Business overview"
          : "Choose a business";
  const navItem = (d: (typeof destinations)[number]) =>
    d.staged ? (
      <span key={d.id} aria-disabled="true">
        {label(d.id, d.label)} <small>Upcoming</small>
      </span>
    ) : (
      <a
        key={d.id}
        href={workspacePath(tenant!.id, d.id)}
        aria-current={d.id === page ? "page" : undefined}
      >
        {label(d.id, d.label)}
      </a>
    );
  if (guard.leaving)
    return (
      <main className="p-8" role="status">
        Opening workspace…
      </main>
    );
  return (
    <WorkspaceRequest.Provider value={guard.request}>
      <div
        className="reserve-workspace"
        onClickCapture={(e) => {
          const anchor = (e.target as HTMLElement).closest("a");
          if (
            anchor &&
            !e.ctrlKey &&
            !e.metaKey &&
            !e.shiftKey &&
            !e.altKey &&
            anchor.getAttribute("href") !== "#workspace-main"
          ) {
            e.preventDefault();
            guard.navigate(anchor.href);
          }
        }}
      >
        <a className="ws-skip" href="#workspace-main">
          Skip to workspace content
        </a>
        <header>
          <div>
            <b>Veni Reserve</b>
            <span className="ws-business">
              {tenant ? tenantName(tenant) : "Business workspace"}
            </span>
          </div>
          <div>
            {context.choices.length > 1 && (
              <label>
                Business{" "}
                <select
                  disabled={!ready}
                  value={tenant?.id ?? ""}
                  onChange={(e) =>
                    guard.navigate(workspacePath(e.target.value))
                  }
                >
                  <option value="" disabled>
                    Choose a business
                  </option>
                  {context.choices.map((t) => (
                    <option key={t.id} value={t.id}>
                      {tenantName(t)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <details>
              <summary>Account</summary>
              <div>
                <button onClick={() => void guard.logout()}>
                  Sign out of this browser
                </button>
                <a href="https://venipublishing.co.za/account/settings/#connected-applications">
                  Disconnect Reserve on all devices
                </a>
              </div>
            </details>
          </div>
        </header>
        <button
          className="ws-menu"
          aria-expanded={drawer}
          aria-controls="ws-navigation"
          onClick={(e) => toggle(e.currentTarget)}
        >
          Workspace menu
        </button>
        <div className="ws-layout">
          <nav
            ref={navigation}
            onKeyDown={(e) => {
              if (drawer && e.key === "Escape") {
                setDrawer(false);
                opener.current?.focus();
              }
            }}
            id="ws-navigation"
            aria-label="Business navigation"
            data-open={drawer}
          >
            {tenant && (
              <a
                href={workspacePath(tenant.id)}
                aria-current={page === "overview" ? "page" : undefined}
              >
                Business overview
              </a>
            )}
            {Array.from(new Set(scoped.map((d) => d.group))).map((group) => (
              <section key={group}>
                <h2>{group}</h2>
                {scoped.filter((d) => d.group === group).map(navItem)}
              </section>
            ))}
          </nav>
          <main id="workspace-main" tabIndex={-1}>
            <h1>{title}</h1>
            {tenant?.status==="ACTIVE" && ["today","calendar"].includes(page) && tenant.capabilities.includes("appointments.create") &&
              <a className="ws-choice" href={workspacePath(tenant.id,"booking")}>New appointment</a>}
            {ready && tenant && !restricted && page === "today" && (
              <SeriesRecovery tenant={tenant.id} subject={subject} />
            )}
            {tenant && (page !== "today" || restricted) && (
              <p className="ws-context">
                {tenant.status} · {tenant.timezone ?? "Timezone unconfigured"}
              </p>
            )}
            {guard.dirty && !guard.pending && !guard.uncertain && (
              <p role="status">Unsaved changes</p>
            )}
            {guard.notice && <p role="alert">{guard.notice}</p>}
            {guard.pending && <p role="status">Saving in this business…</p>}
            {guard.uncertain && !guard.pending && (
              <section role="alert">
                <h2>Save outcome unconfirmed</h2>
                <p>
                  Check the saved records in this business before editing again.
                </p>
                <button onClick={() => void guard.reconcile()}>
                  Read saved records
                </button>
                {guard.records && (
                  <>
                    <p>
                      Confirm the original operation against the saved
                      revisions. If its outcome is unclear, leave this editor
                      locked.
                    </p>
                    {guard.records.length ? (
                      <ul>
                        {guard.records.map((r, i) => (
                          <li key={i}>{r}</li>
                        ))}
                      </ul>
                    ) : (
                      <p>No saved records found.</p>
                    )}
                    <button onClick={guard.acknowledge}>
                      I verified the original outcome. Reopen editor
                    </button>
                  </>
                )}
              </section>
            )}
            {guard.destination && (
              <section role="alertdialog" aria-label="Unsaved changes">
                <h2>Leave with unsaved changes?</h2>
                <button autoFocus onClick={guard.cancel}>
                  Continue editing
                </button>{" "}
                <button onClick={guard.discard}>
                  Discard changes and leave
                </button>{" "}
                <button onClick={guard.save}>Save changes</button>
              </section>
            )}
            <div
              inert={guard.pending || !!guard.uncertain || !!guard.destination}
              onChangeCapture={(e) => {
                const el = e.target as HTMLInputElement;
                const form = el.closest("form");
                if (form && !form.hasAttribute("data-series-preview") && page !== "booking" && page !== "clients" && page !== "requests") {
                  form.dataset.resource =
                    "/api/workspace/tenants/" +
                    tenant?.id +
                    "/" +
                    (form.dataset.collection ??
                      (page === "customization" ? "themes" : page));
                  guard.changed(form);
                }
              }}
            >
              {restricted ? (
                <p>
                  This business is {tenant.status.toLowerCase()}. Configuration
                  and operations are restricted.
                </p>
              ) : tenant && page === "detail" && appointment ? (
                <AppointmentDetail
                  subject={subject}
                  tenant={tenant}
                  id={appointment}
                />
              ) : tenant && page === "requests" ? (
                <ReceptionRequests key={JSON.stringify([subject,tenant.id,tenant.capabilities])} subject={subject} tenant={tenant}/>
              ) : tenant && !ready && (page === "clients" || page === "booking") ? (
                <p role="status">Opening customer workspace…</p>
              ) : tenant && page === "clients" ? (
                <CustomerContacts key={JSON.stringify([subject,tenant.id,tenant.capabilities])} tenant={tenant} subject={subject}/>
              ) : tenant && page === "booking" ? (
                <CreateAppointment key={subject+tenant.id} tenant={tenant} subject={subject}/>
              ) : tenant && page === "calendar" ? (
                <OperationalCalendar
                  subject={subject}
                  key={JSON.stringify([
                    subject,
                    tenant.id,
                    tenant.timezone,
                    tenant.capabilities,
                  ])}
                  tenant={tenant}
                />
              ) : tenant && page === "today" ? (
                <TodayAgenda
                  subject={subject}
                  key={JSON.stringify([subject,tenant.id,tenant.timezone,tenant.capabilities])}
                  tenant={tenant}
                />
              ) : tenant && page !== "overview" ? (
                <>
                  <WorkspaceEditor tenant={tenant} page={page} />
                  {ready && page==="staff" && tenant.status==="ACTIVE" && tenant.capabilities.includes("staff.manage") && <PracticeTeam key={subject+tenant.id} tenant={tenant.id}/>}
                  {ready && page==="settings" && tenant.status==="ACTIVE" && tenant.capabilities.includes("tenant.settings_manage") && <><PracticeConfiguration key={"practice"+subject+tenant.id} tenant={tenant.id}/><CapturePolicies key={"capture"+subject+tenant.id} subject={subject} tenant={tenant.id}/><BookingAdmission key={"admission"+subject+tenant.id} subject={subject} tenant={tenant.id}/></>}
                </>
              ) : (
                <>
                  {!tenant && (
                    <p>
                      {context.choices.length
                        ? "Select the business you want to open."
                        : "No businesses are available to this account."}
                    </p>
                  )}
                  {!tenant &&
                    context.choices.map((t) => (
                      <a
                        className="ws-choice"
                        key={t.id}
                        href={workspacePath(t.id, page)}
                      >
                        {tenantName(t)}
                      </a>
                    ))}
                  {tenant && (
                    <>
                      {ready && tenant.capabilities.includes("tenant.settings_manage") && <WorkspaceActivation key={subject+tenant.id} tenant={tenant.id} subject={subject} refreshContext={guard.refreshContext} />}
                      <h2>Workspace access</h2>
                      {scoped.some((d) => !d.staged) ? (
                        <div className="ws-links">
                          {scoped.filter((d) => !d.staged).map(navItem)}
                        </div>
                      ) : (
                        <p>
                          Your current access includes no configuration editors.
                        </p>
                      )}
                      {scoped.some((d) => d.staged) && (
                        <p>
                          Operational pages marked Upcoming are in development.
                        </p>
                      )}
                    </>
                  )}
                  <button
                    onClick={() => setCreating(!creating)}
                    aria-expanded={creating}
                  >
                    Business setup
                  </button>
                  {ready && <JoinPractice/>}
                  {creating && <Bootstrap navigate={guard.navigate} />}
                </>
              )}
            </div>
          </main>
        </div>
        <nav className="ws-mobile" aria-label="Primary mobile navigation">
          {scoped.filter((d) => d.group === "Operate" && !["booking","requests"].includes(d.id)).map(navItem)}
          <button
            aria-expanded={drawer}
            aria-controls="ws-navigation"
            onClick={(e) => {
              toggle(e.currentTarget);
              window.scrollTo(0, 0);
            }}
          >
            More
          </button>
        </nav>
      </div>
    </WorkspaceRequest.Provider>
  );
}
