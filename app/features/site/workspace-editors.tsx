import { useEffect, useRef, useState } from "react";
import { defaults, ProfileFields, type Profile } from "./profile-fields";
import { useWorkspaceRequest } from "./workspace-request";
import {
  workspacePath,
  type WorkspaceTenant,
} from "../../lib/workspace-context";
import { LocalLocations } from "./local-locations";
import { LocalServices } from "./local-services";
import { LocalStaff } from "./local-staff";
import { LocalThemeStudio } from "./local-theme-studio";

const apiBase = "/api/workspace";
function Settings({ tenant }: { tenant: WorkspaceTenant }) {
  const request = useWorkspaceRequest(),
    [profile, setProfile] = useState<Profile | null>(null),
    [revision, setRevision] = useState(0),
    [message, setMessage] = useState("Loading settings…");
  const path = apiBase + "/tenants/" + tenant.id + "/settings";
  const generation = useRef(0);
  async function load() {
    const current = ++generation.current;
    const r = await request(path);
    if (!r.ok) throw Error();
    const result = (await r.json()) as {
      settings: Profile | null;
      revision: number;
    };
    if (current !== generation.current) return;
    setProfile(result.settings ?? defaults);
    setRevision(result.revision);
    setMessage("");
  }
  useEffect(() => {
    void load().catch(() => setMessage("Settings could not be loaded."));
    return () => {
      generation.current++;
    };
  }, [path]);
  return (
    <>
      <p role="status">{message}</p>
      {profile && (
        <form
          className="max-w-xl space-y-3"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              const r = await request(path, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                  expected_revision: revision,
                  settings: profile,
                }),
              });
              if (!r.ok) {
                setMessage(
                  r.status === 409
                    ? "Revision conflict. Reload the saved version to review it."
                    : "Settings could not be confirmed.",
                );
                return;
              }
              const saved = (await r.json()) as {
                revision: number;
                settings: Profile;
              };
              setRevision(saved.revision);
              setProfile(saved.settings);
              setMessage("Saved revision " + saved.revision + ".");
            } catch {
              setMessage("Settings could not be confirmed.");
            }
          }}
        >
          <ProfileFields
            profile={profile}
            setProfile={(next) => {
              generation.current++;
              setProfile(next);
            }}
          />
          <button>Save business settings</button>{" "}
          <button
            type="button"
            onClick={() =>
              void load().catch(() => setMessage("Reload failed."))
            }
          >
            Reload saved version / discard edits
          </button>
        </form>
      )}
    </>
  );
}
export function WorkspaceEditor({
  tenant,
  page,
}: {
  tenant: WorkspaceTenant;
  page: string;
}) {
  const props = {
    apiBase,
    tenantId: tenant.id,
    defaultCurrency: tenant.currency ?? defaults.default_currency,
  };
  switch (page) {
    case "settings":
      return <Settings tenant={tenant} />;
    case "locations":
      return <LocalLocations {...props} />;
    case "services":
      return <LocalServices {...props} />;
    case "staff":
      return (
        <LocalStaff
          {...props}
          colours={tenant.capabilities.includes("staff.manage")}
          eligibility={["services.read", "services.manage"].every((c) =>
            tenant.capabilities.includes(c),
          )}
        />
      );
    case "customization":
      return <LocalThemeStudio {...props} />;
    default:
      return null;
  }
}
export function Bootstrap({ navigate }: { navigate: (path: string) => void }) {
  const request = useWorkspaceRequest(),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  async function create(separate: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      const key = await request(
        apiBase + (separate ? "/new-request" : "/session"),
        { method: separate ? "POST" : "GET" },
      );
      if (!key.ok) throw Error();
      if (separate) {
        setMessage("A separate creation request is ready.");
        return;
      }
      const { request_key } = (await key.json()) as { request_key: string };
      const result = await request(apiBase + "/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ request_key }),
      });
      if (!result.ok) throw Error();
      const { tenant_id } = (await result.json()) as { tenant_id: string };
      navigate(workspacePath(tenant_id));
    } catch {
      setMessage("Creation could not be confirmed. Retry the current request.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-3">
      <button disabled={busy} onClick={() => void create(false)}>
        Create or recover business
      </button>{" "}
      <button disabled={busy} onClick={() => void create(true)}>
        Prepare a separate new business
      </button>
      <p role="status">{message}</p>
    </div>
  );
}
