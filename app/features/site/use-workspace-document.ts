import { mutationResource } from "../../lib/appointment-decision";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  requiresWorkspaceReload,
  type WorkspaceContext,
} from "../../lib/workspace-context";

// Each scoped navigation obtains a fresh server-rendered document. The old
// document is retired synchronously, before a late read can update its editor.
export function useWorkspaceDocument(
  context: WorkspaceContext,
  subject: string,
  updateContext: (value: WorkspaceContext) => void,
) {
  const tenant = context.selected?.id,
    root = "/api/workspace",
    prefix = root + "/tenants/" + tenant + "/";
  const journal = "reserve.workspace.pending." + subject + "." + tenant;
  const verifiedContext = useRef(context);
  const verifyNow = useRef<(() => Promise<void>) | undefined>(undefined);
  const life = useRef({
    retired: false,
    controller: new AbortController(),
    writing: false,
    uncertain: "",
    checking: false,
  });
  const forms = useRef(new Set<HTMLFormElement>()),
    [dirty, setDirty] = useState(false);
  const [pending, setPending] = useState(false),
    [uncertain, setUncertain] = useState(""),
    [leaving, setLeaving] = useState(false),
    [destination, setDestination] = useState(""),
    [notice, setNotice] = useState(""),
    [records, setRecords] = useState<string[] | null>(null);
  function retire(path: string, replace = false) {
    const state = life.current;
    state.retired = true;
    state.controller.abort();
    setLeaving(true);
    if (replace) window.location.replace(path);
    else window.location.assign(path);
  }
  function navigate(path: string) {
    if (life.current.writing || life.current.uncertain) {
      setNotice("Resolve the current save before leaving this business.");
      return;
    }
    if (forms.current.size) {
      setDestination(path);
      return;
    }
    retire(path);
  }
  function changed(form: HTMLFormElement | null) {
    if (form) {
      forms.current.add(form);
      setDirty(true);
    }
  }
  function discard() {
    forms.current.clear();
    setDirty(false);
    if (destination === "logout") void signOut();
    else retire(destination);
  }
  function save() {
    setDestination("");
    const form = forms.current.values().next().value;
    form?.requestSubmit();
  }
  function marker(path: string) {
    setRecords(null);
    life.current.uncertain = path;
    setUncertain(path);
    if (path) sessionStorage.setItem(journal, path);
    else sessionStorage.removeItem(journal);
  }
  const request = useCallback<typeof fetch>(async (input, init = {}) => {
    const path = String(input),
      state = life.current,
      operation = path.slice(prefix.length),
      practice = path.startsWith(prefix) && operation.startsWith("practice/"),
      reviewedResource = path.startsWith(prefix) && (operation === "series" || /^(?:contacts|creation|capture-policies|admission|requests|practice)\//.test(operation)),
      command = practice && typeof init.body === "string" ? JSON.parse(init.body) : null,
      practiceWrite = practice && (["practice/followup","practice/save-week","practice/save-defaults","practice/save-grace","practice/exception","practice/extra"].includes(operation) ||
        (operation === "practice/team" && command?.action !== "list") ||
        (["practice/form","practice/sources"].includes(operation) && command?.expected != null)),
      write = (init.method ?? "GET") !== "GET" && (!reviewedResource || practiceWrite || ["contacts/commit","creation/commit","creation/register","capture-policies/commit","admission/commit","requests/commit"].includes(operation));
    const scoped = !!tenant && path.startsWith(prefix);
    if (
      state.retired ||
      (!scoped &&
        !["/session", "/new-request", "/bootstrap", "/join-practice"].some(
          (p) => path === root + p,
        ))
    )
      throw Error("Inactive workspace");
    if (write && (state.writing || state.uncertain))
      throw Error("Save already pending");
    // Appointment commands reconcile their subject-bound operation key against an M4 receipt.
    const configurationWrite =
      scoped && !reviewedResource && operation !== "setup" && operation !== "staff-link" && !mutationResource.test(operation);
    const collection = scoped
      ? prefix + path.slice(prefix.length).split("/")[0]
      : "";
    const form =
      document.activeElement?.closest("form") ??
      Array.from(forms.current).find((f) => f.dataset.resource === collection);
    if (write) {
      state.writing = true;
      setPending(true);
      if (configurationWrite) marker(collection);
    }
    try {
      const headers = new Headers(init.headers);
      headers.set("X-Reserve-Subject", subject);
      const res = await fetch(path, {
        ...init,
        headers,
        cache: "no-store",
        signal: write ? undefined : init.signal ? AbortSignal.any([state.controller.signal,init.signal]) : state.controller.signal,
      }).catch((failure: unknown) => {
        if (!state.retired && !init.signal?.aborted) {
          setNotice(write
            ? "Connection interrupted. Reconnect and check the original operation before submitting again."
            : "Connection interrupted. Reconnect to refresh the workspace.");
        }
        throw failure;
      });
      if (state.retired) throw Error("Inactive workspace");
      if (res.status >= 500) {
        setNotice(write
          ? "Service unavailable. The result is unconfirmed. Check the original operation when service returns."
          : "Service unavailable. Retry this read when service returns.");
      }
      const missingProfile = res.status === 404 && path.startsWith(prefix+"contacts/") &&
        (await res.clone().json<{error?:string}>().catch(()=>null))?.error === "profile_unavailable";
      if ([401, 403, 404].includes(res.status) && !missingProfile) {
        if (write && configurationWrite) marker("");
        try {
          sessionStorage.setItem(journal+".access",res.status===401?"reauth":"access");
        } catch { /* Access enforcement must still retire this document. */ }
        retire(window.location.href, true);
        throw Error(res.status===401?"Sign in again":"Workspace permission changed");
      }
      if (!write && scoped && operation === "setup" && res.ok && forms.current.size) {
        const saved = await res.clone().json<{phase?:string}>();
        if (saved.phase && !["draft","owner_only"].includes(saved.phase)) {
          for (const edited of forms.current) {
            if (edited.dataset.resource === path) {
              forms.current.delete(edited);
              setNotice("");
            }
          }
          setDirty(forms.current.size > 0);
        }
      }
      if (write && res.status < 500) {
        if (res.ok && scoped) await res.clone().json();
        if (configurationWrite) marker("");
        if (res.ok && form) {
          forms.current.delete(form);
          setDirty(forms.current.size > 0);
        }
      }
      return res;
    } finally {
      if (write) {
        state.writing = false;
        setPending(false);
      }
    }
  },[subject,tenant,prefix,journal]);
  async function reconcile() {
    const path = life.current.uncertain;
    if (!path.startsWith(prefix) || life.current.writing) return;
    try {
      const r = await request(path);
      if (!r.ok) throw Error();
      const value = (await r.json()) as Record<string, unknown> & {
          settings?: { display_name: string };
          revision?: number;
        },
        kind = path.slice(prefix.length);
      if (kind === "settings")
        setRecords(
          value.settings
            ? [value.settings.display_name + " · revision " + value.revision]
            : [],
        );
      else {
        const rows = value[kind];
        if (!Array.isArray(rows)) throw Error("Unexpected readback");
        setRecords(
          rows.map(
            (row) =>
              (row.name ?? row.kind ?? "Record") +
              " · " +
              (row.eligibility_id ??
                row.theme_id ??
                row.staff_id ??
                row.service_id ??
                row.location_id ??
                "") +
              " · revision " +
              (row.revision ?? row.current_revision),
          ),
        );
      }
    } catch {
      setNotice(
        "Saved records are unavailable. Check again before continuing.",
      );
    }
  }
  useEffect(() => {
    const state = life.current;
    const reason=sessionStorage.getItem(journal+".access");
    sessionStorage.removeItem(journal+".access");
    if(reason==="reauth")setNotice("You have signed in again. Check the original receipt for any unconfirmed operation.");
    if(reason==="access")setNotice("Workspace access changed. Check the available actions for this business.");
    const recorded = sessionStorage.getItem(journal);
    if (recorded?.startsWith(prefix)) marker(recorded);
    const unload = (e: BeforeUnloadEvent) => {
      if (
        !state.retired &&
        (forms.current.size || state.writing || state.uncertain)
      ) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    const restore = (e: PageTransitionEvent) => {
      if (e.persisted) retire(window.location.href, true);
    };
    const hide = () => {
      document.documentElement.style.visibility = "hidden";
      state.retired = true;
      state.controller.abort();
    };
    const other = (e: StorageEvent) => {
      if (e.key === "reserve.workspace.signout") retire("/app", true);
    };
    async function verify() {
      if (
        state.retired ||
        state.checking ||
        document.visibilityState !== "visible"
      )
        return;
      state.checking = true;
      try {
        const r = await fetch(tenant ? prefix + "context" : root + "/context", {
          cache: "no-store",
          headers: { "X-Reserve-Subject": subject },
          signal: state.controller.signal,
        });
        if (!r.ok) {
          if (!state.retired) retire(window.location.href, true);
          return;
        }
        const next = (await r.json()) as WorkspaceContext;
        if (
          !state.retired &&
          requiresWorkspaceReload(verifiedContext.current, next)
        ) {
          // Identity, lifecycle and permissions take priority over browser state.
          retire(window.location.href, true);
        } else if (!state.retired) {
          // Replace every display field and choice from this verified read. Keep
          // the current editor and its write journal mounted in the same scope.
          verifiedContext.current = next;
          updateContext(next);
        }
      } catch {
        if (!state.retired) retire(window.location.href, true);
      } finally {
        state.checking = false;
      }
    }
    const edited = (e: Event) => {
      if (e.target instanceof HTMLFormElement) changed(e.target);
    };
    document.addEventListener("workspace-edit", edited);
    verifyNow.current = verify;
    const timer = window.setInterval(() => void verify(), 30000);
    window.addEventListener("beforeunload", unload);
    window.addEventListener("pageshow", restore);
    window.addEventListener("pagehide", hide);
    window.addEventListener("storage", other);
    document.addEventListener("visibilitychange", verify);
    return () => {
      document.removeEventListener("workspace-edit", edited);
      verifyNow.current = undefined;
      window.clearInterval(timer);
      window.removeEventListener("beforeunload", unload);
      window.removeEventListener("pageshow", restore);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("storage", other);
      document.removeEventListener("visibilitychange", verify);
    };
  }, [journal]);
  function acknowledge() {
    if (records === null || life.current.writing) return;
    marker("");
    forms.current.clear();
    retire(window.location.href, true);
  }
  function logout() {
    if (
      forms.current.size &&
      !life.current.writing &&
      !life.current.uncertain
    ) {
      setDestination("logout");
      return;
    }
    void signOut();
  }
  async function signOut() {
    try {
      const r = await fetch(root + "/logout", {
        method: "POST",
        headers: { "X-Reserve-Subject": subject },
      });
      if (r.status === 401 || r.status === 403) {
        retire("/app", true);
        return;
      }
      if (r.ok) {
        localStorage.setItem("reserve.workspace.signout", crypto.randomUUID());
        retire("/", true);
      } else setNotice("Sign-out failed. Try again.");
    } catch {
      setNotice("Sign-out failed. Try again.");
    }
  }
  return {
    request,
    refreshContext: () => verifyNow.current?.(),
    navigate,
    changed,
    discard,
    save,
    pending,
    dirty,
    uncertain,
    reconcile,
    leaving,
    destination,
    cancel: () => setDestination(""),
    notice,
    logout,
    records,
    acknowledge,
  };
}
