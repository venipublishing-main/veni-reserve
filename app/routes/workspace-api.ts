import { workspaceActivation } from "../lib/workspace-activation.server";
import { deskTransport } from "../lib/desk-dispatch.server";
import { WorkspaceTiming } from "../lib/workspace-timing.server";
import { practiceConfiguration } from "../lib/practice-configuration.server";
import { workspaceRequests } from "../lib/reception-requests.server";
import { workspaceBookingAdmission } from "../lib/booking-admission.server";
import { workspaceCapturePolicy } from "../lib/capture-policy.server";
import {workspaceContacts} from "../lib/customer-contacts.server";
import {
  projectMoveDay,
  projectMovePractitioners,
  validMoveDate,
  moveFailures,
} from "../lib/appointment-move";
import { workspaceCreation } from "../lib/workspace-creation.server";
import { commands, isOperation } from "../lib/appointment-decision";
import { mutateFromWorkspace } from "../lib/workspace-appointment-decision.server";
import { env } from "cloudflare:workers";
import type { LoaderFunctionArgs } from "react-router";
import { reserveAccount } from "../lib/reserve-account.server";
import {
  privateHeaders,
  rejectAccountWrite,
  unavailable,
  workspaceSubjectError,
} from "../lib/product-access.server";
import {
  resolveWorkspace,
  type workspaceRpc as providerRpc,
} from "../lib/workspace-context.server";
import { calendarQuery, projectCalendar } from "../lib/operational-calendar";
import { historyQuery, projectDetail } from "../lib/appointment-detail";
import { agendaRequest, initialOrder } from "../lib/agenda-order";
import { agendaQuery, projectAgenda } from "../lib/today-agenda";
import { tenantIdPattern } from "../lib/workspace-context";
import { tenantWorkspace } from "../lib/tenant-workspace.server";

export async function loader(args: LoaderFunctionArgs) {
  const timing = new WorkspaceTiming();
  const deadline=Date.now()+5000;
  const transport=deskTransport(env,deadline,timing.correlation,args.request.signal);
  const response=timing.finish(await handleWorkspace(args,timing,transport.call,deadline));
  const outcome=transport.outcome();
  if(outcome) response.headers.set("X-Reserve-Dispatch",outcome==="committed" && !response.ok ? "uncertain" : outcome);
  return response;
}
async function handleWorkspace({ request, params }: LoaderFunctionArgs, timing: WorkspaceTiming, dispatch: typeof providerRpc, deadline: number) {
  const workspaceRpc: typeof providerRpc = (bindings, token, name, body, timeout, _correlation, headers) => timing.measure("rpc", () => dispatch(bindings, token, name, body, timeout, timing.correlation, headers));
  const account = reserveAccount(request, env);
  if (!account) return unavailable();
  const url = new URL(request.url);
  const error = (code: string, status: number) =>
    Response.json({ error: code }, { status, headers: privateHeaders });
  if (
    request.method !== "GET" &&
    (request.headers.get("Origin") !== url.origin ||
      !["same-origin", null].includes(request.headers.get("Sec-Fetch-Site")))
  )
    return error("origin_required", 403);
  const path = "/" + params["*"];
  const logout = path === "/logout";
  try {
    if (logout) {
      const fault = workspaceSubjectError(
        request,
        await account.browserSubject(request),
      );
      return fault
        ? rejectAccountWrite(request, error(fault.error, fault.status))
        : account.signOut(request);
    }
    const session = await timing.measure("account", () => account.currentSession(request, true, deadline));
    if (!session) return error("unauthenticated", 401);
    const fault = workspaceSubjectError(request, session.id);
    if (fault)
      return rejectAccountWrite(request, error(fault.error, fault.status));
    const secure = url.protocol === "https:";
    const name = secure ? "__Host-vr_setup_request" : "vr_setup_request";
    const receipts = (request.headers.get("Cookie") ?? "")
      .split(";")
      .map((v) => v.trim())
      .filter((v) => v.startsWith(name + "="));
    const key = receipts.length === 1 ? receipts[0].slice(name.length + 1) : "";
    const receipt = (v: string) =>
      name +
      "=" +
      v +
      "; HttpOnly; SameSite=Strict; Path=/; Max-Age=3600" +
      (secure ? "; Secure" : "");
    const parts = path.split("/");
    const scoped = parts[1] === "tenants";
    if (scoped && !tenantIdPattern.test(parts[2]))
      return error("tenant_unavailable", 404);
    const context = await timing.measure("context", () => resolveWorkspace(
      env, session.token, scoped ? parts[2] : null, workspaceRpc,
    ));
    if (context instanceof Response) return context;
    if (
      request.method === "GET" &&
      (path === "/context" ||
        (scoped && parts.length === 4 && parts[3] === "context"))
    )
      return Response.json(context, { headers: privateHeaders });
    if (scoped && !context.selected?.capabilities.includes("tenant.read"))
      return error("access_denied", 403);
    if (scoped && parts.length === 4 && parts[3] === "setup")
      return workspaceActivation(request,parts[2],(name,body)=>workspaceRpc(env,session.token,name,body));
    if (scoped && parts.length === 5 && parts[3] === "requests")
      return workspaceRequests(request,parts[2],parts[4],(name,args,budget)=>workspaceRpc(env,session.token,name,args,budget));
    if (scoped && parts.length === 5 && parts[3] === "admission")
      return await workspaceBookingAdmission(request,parts[2],parts[4],(name,args)=>workspaceRpc(env,session.token,name,args));
    if (scoped && parts.length === 5 && parts[3] === "capture-policies")
      return workspaceCapturePolicy(request,parts[2],parts[4],(name,args)=>workspaceRpc(env,session.token,name,args));
    if (scoped && parts.length === 5 && parts[3] === "contacts")
      return await workspaceContacts(request,parts[2],parts[4],(name,args)=>workspaceRpc(env,session.token,name,args));
    if (scoped && parts.length === 5 && parts[3] === "creation")
      return await workspaceCreation(request,parts[2],parts[4],(name,args)=>workspaceRpc(env,session.token,name,args));
    if (
      scoped &&
      parts.length === 6 &&
      parts[3] === "appointments" &&
      ["move-day", "move-practitioners"].includes(parts[5])
    ) {
      if (request.method !== "GET") return error("method_unavailable", 405);
      const roster = parts[5] === "move-practitioners";
      const q = url.searchParams,
        destination = q.get("practitioner"),
        day = q.get("day"),
        rev = q.get("revision") ?? "";
      if (
        !tenantIdPattern.test(parts[4]) ||
        (destination !== null && !tenantIdPattern.test(destination)) ||
        (day !== null && !validMoveDate(day)) ||
        !/^[1-9]\d{0,9}$/.test(rev) ||
        +rev >= 2147483647 ||
        [...q.keys()].some(
          (k) =>
            !(
              roster ? ["revision"] : ["day", "revision", "practitioner"]
            ).includes(k) || q.getAll(k).length !== 1,
        )
      )
        return error("invalid_query", 400);
      const response = await workspaceRpc(
        env,
        session.token,
        roster ? "move_practitioners" : "named_move_day",
        {
          target: parts[2],
          booking: parts[4],
          expected: +rev,
          ...(roster ? {} : { on_date: day, destination }),
        },
      );
      if (response.status === 401 || response.status === 403)
        return error("access_denied", 403);
      const value = await response.json<{ message?: string }>();
      if (!response.ok) {
        if (value.message === "subject_unavailable")
          return error("appointment_unavailable", 422);
        if (
          response.status === 409 &&
          value.message &&
          (Object.hasOwn(moveFailures, value.message) ||
            ["invalid_state", "revision_conflict"].includes(value.message))
        )
          return error(value.message, 409);
        return error("dependency_unavailable", 503);
      }
      return Response.json(
        roster
          ? projectMovePractitioners(value, +rev)
          : projectMoveDay(value, +rev, day),
        {
          headers: privateHeaders,
        },
      );
    }
    if (scoped && parts.length === 5 && parts[3] === "appointments") {
      if (request.method !== "GET") return error("method_unavailable", 405);
      if (!tenantIdPattern.test(parts[4]))
        return error("appointment_unavailable", 422);
      const query = historyQuery(url.searchParams);
      if (!query) return error("invalid_query", 400);
      const response = await workspaceRpc(
        env,
        session.token,
        "appointment_detail",
        { target: parts[2], booking: parts[4], ...query },
      );
      if (!response.ok) return error("dependency_unavailable", 503);
      const v = await response.json<{ error?: string }>();
      if (v.error === "access_denied") return error(v.error, 403);
      if (v.error === "appointment_unavailable") return error(v.error, 422);
      if (v.error === "detail_changed") return error(v.error, 409);
      if (v.error === "invalid_query") return error(v.error, 400);
      if (v.error) return error("dependency_unavailable", 503);
      return Response.json(projectDetail(v), { headers: privateHeaders });
    }
    if (
      scoped &&
      parts.length === 4 &&
      ["agenda", "calendar"].includes(parts[3])
    ) {
      const calendar = parts[3] === "calendar";
      if (request.method !== "GET") return error("method_unavailable", 405);
      const options = agendaRequest(url.searchParams,calendar);
      if (!options) return error("invalid_query",400);
      const query = calendar ? calendarQuery(options.q) : agendaQuery(options.q);
      if (!query) return error("invalid_query", 400);
      const response = await workspaceRpc(
        env,
        session.token,
        calendar ? "calendar_page" : "today_agenda",
        {
          target: parts[2],
          ...query,
        }, undefined, undefined, options.headers,
      );
      if (!response.ok) return error("dependency_unavailable", 503);
      const value = await response.json();
      const code =
        value && typeof value === "object" && "error" in value
          ? value.error
          : null;
      if (code === "access_denied") return error("access_denied", 403);
      if (code === "cursor_expired") return error(code, 409);
      if (
        code === "staff_link_required" ||
        code === "location_unavailable" ||
        code === "filter_unavailable"
      )
        return error(code, 422);
      if (code === "invalid_query") return error("invalid_query", 400);
      if (code) return error("dependency_unavailable", 503);
      const page = "span" in query ? projectCalendar(value,query.span) : projectAgenda(value);
      // A pre-v73 deployment can serve a first chronological page only.
      if (options.order && page.order!==options.order &&
          (page.order || options.order!==initialOrder || query.after_id))
        return error("dependency_unavailable",503);
      return Response.json(page, {headers:privateHeaders});
    }
    if (request.body) {
      if (
        request.headers.get("Content-Type")?.split(";")[0].trim() !==
        "application/json"
      )
        return error("unsupported_media_type", 415);
      // Bound streamed bodies too, including requests without Content-Length.
      const reader = request.body.getReader();
      const buffer = new Uint8Array(16384);
      let length = 0;
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          if (length + chunk.value.length > buffer.length)
            return error("body_too_large", 413);
          buffer.set(chunk.value, length);
          length += chunk.value.length;
        }
      } finally {
        reader.releaseLock();
      }
      request = new Request(url, {
        method: request.method,
        headers: request.headers,
        body: buffer.subarray(0, length),
      });
    }
    if (scoped && parts.length===4 && parts[3]==="series" && request.method==="POST") {
      const body=await request.json().catch(()=>null) as {key?:string;action?:string;input?:unknown}|null;
      if(!body?.action || !["preview","accept","recover","stop","tags"].includes(body.action) ||
        (body.action!=="tags" && !tenantIdPattern.test(body.key??""))) return error("invalid_input",400);
      const result=await workspaceRpc(env,session.token,"series_plan",{
        target:parts[2],operation_key:body.action==="tags"?null:body.key,action:body.action,input:body.input??{}
      });
      if(result.ok){
        const plan=await result.json();
        if(!plan || typeof plan!=="object") return error("access_denied",403);
        return Response.json(plan,{headers:privateHeaders});
      }
      if(result.status===403||result.status===401)return error("access_denied",403);
      const failure=await result.json<{message?:string}>();
      const code=failure.message;
      return error(code&&["unfinished_creation","series_settled","series_limit","empty_series","timezone_changed","idempotency_conflict","acknowledgement_required","no_eligible_occurrences"].includes(code)?code:"invalid_input",result.status>=500?503:409);
    }
    if (path === "/join-practice" && request.method === "POST") {
      const body = await request.json() as {code?:unknown};
      if (typeof body?.code !== "string" || !/^[a-f0-9]{64}$/.test(body.code)) return error("invalid_code",422);
      const result=await workspaceRpc(env,session.token,"practice_team",{target:null,action:"accept",code:body.code,member:null,email:null,role_code:null,request_key:null});
      return result.ok ? Response.json(await result.json(),{headers:privateHeaders}) : error("invitation_unavailable",result.status===403?422:result.status>=500?503:409);
    }
    if (scoped && parts.length === 5 && parts[3] === "practice")
      return await practiceConfiguration(request, parts[2], parts[4],
        (routine, args) => workspaceRpc(env, session.token, routine, args));
    if (
      scoped &&
      parts[3] === "appointments" &&
      isOperation(parts[5]) &&
      (parts.length === 6 || (parts.length === 7 && parts[6] === "receipt"))
    ) {
      if (!tenantIdPattern.test(parts[4]) || url.search)
        return error("invalid_decision", 400);
      const operation = parts[5];
      return await mutateFromWorkspace(
        request,
        parts[2],
        parts[4],
        parts.length === 7,
        (args) =>
          workspaceRpc(env, session.token, commands[operation].rpc, args),
        operation,
      );
    }
    if (scoped && parts.length === 4 && parts[3] === "staff-link") {
      if (request.method === "GET") {
        const q = url.searchParams,
          staff = q.get("staff"),
          member = q.get("member_user"),
          key = q.get("creation_key");
        if (
          !staff ||
          !member ||
          !tenantIdPattern.test(staff) ||
          !tenantIdPattern.test(member) ||
          (key !== null && !tenantIdPattern.test(key)) ||
          [...q.keys()].some(
            (k) =>
              !["staff", "member_user", "creation_key"].includes(k) ||
              q.getAll(k).length !== 1,
          )
        )
          return error("invalid_link", 400);
        const response = await workspaceRpc(
          env,
          session.token,
          "read_staff_link",
          { target: parts[2], staff, member_user: member, creation_key: key },
        );
        if (!response.ok) return error("dependency_unavailable", 503);
        const value = (await response.json()) as {
          link?: string | null;
          error?: string;
        };
        if (value.error === "access_denied") return error("access_denied", 403);
        if (
          value.link !== null &&
          (!value.link || !tenantIdPattern.test(value.link))
        )
          return error("dependency_unavailable", 503);
        return Response.json({ link: value.link }, { headers: privateHeaders });
      }
      if (!["PUT", "POST"].includes(request.method))
        return error("method_unavailable", 405);
      const body = await request.json().catch(() => null);
      if (request.method === "POST") {
        if (
          !body ||
          typeof body !== "object" ||
          Object.keys(body).length !== 3 ||
          !("staff" in body) ||
          typeof body.staff !== "string" ||
          !tenantIdPattern.test(body.staff) ||
          !("member_user" in body) ||
          typeof body.member_user !== "string" ||
          !tenantIdPattern.test(body.member_user) ||
          !("decision_key" in body) ||
          typeof body.decision_key !== "string" ||
          !tenantIdPattern.test(body.decision_key)
        )
          return error("invalid_link", 400);
        const response = await workspaceRpc(
          env,
          session.token,
          "prepare_staff_link",
          { target: parts[2], ...body },
        );
        if (!response.ok) return error("dependency_unavailable", 503);
        const value = await response.json<{
          error?: string;
          creation_key?: string;
        }>();
        if (value.error === "access_denied") return error(value.error, 403);
        if (value.error === "link_conflict") return error(value.error, 409);
        if (!value.creation_key || !tenantIdPattern.test(value.creation_key))
          return error("dependency_unavailable", 503);
        return Response.json(
          { creation_key: value.creation_key },
          { headers: privateHeaders },
        );
      }
      if (
        !body ||
        typeof body !== "object" ||
        Array.isArray(body) ||
        !("staff" in body) ||
        typeof body.staff !== "string" ||
        !tenantIdPattern.test(body.staff) ||
        !("member_user" in body) ||
        typeof body.member_user !== "string" ||
        !tenantIdPattern.test(body.member_user) ||
        !("revoke_link" in body) ||
        typeof body.revoke_link !== "boolean" ||
        !("expected_link" in body) ||
        (body.revoke_link
          ? typeof body.expected_link !== "string" ||
            !tenantIdPattern.test(body.expected_link)
          : body.expected_link !== null) ||
        ("creation_key" in body
          ? body.revoke_link ||
            typeof body.creation_key !== "string" ||
            !tenantIdPattern.test(body.creation_key) ||
            Object.keys(body).length !== 5
          : Object.keys(body).length !== 4)
      )
        return error("invalid_link", 400);
      if (!body.revoke_link && !("creation_key" in body))
        return error("creation_key_required", 422);
      const response = await workspaceRpc(
        env,
        session.token,
        "creation_key" in body ? "establish_staff_link" : "set_staff_user_link",
        {
          target: parts[2],
          staff: body.staff,
          member_user: body.member_user,
          ...("creation_key" in body
            ? { creation_key: body.creation_key }
            : {
                revoke_link: body.revoke_link,
                expected_link: body.expected_link,
              }),
        },
      );
      if (!response.ok) return error("dependency_unavailable", 503);
      const result = (await response.json()) as {
        link?: string;
        revoked?: boolean;
        error?: string;
      };
      if (result.error === "access_denied") return error("access_denied", 403);
      if (result.error === "link_conflict") return error("link_conflict", 409);
      if (result.error === "invalid_link") return error("invalid_link", 422);
      if (
        !result.link ||
        !tenantIdPattern.test(result.link) ||
        ("creation_key" in body
          ? result.revoked !== undefined
          : result.revoked !== body.revoke_link)
      )
        return error("dependency_unavailable", 503);
      return Response.json(
        { link: result.link, revoked: body.revoke_link },
        { headers: privateHeaders },
      );
    }
    return await tenantWorkspace(
      request,
      path,
      { id: session.id },
      session.token,
      key,
      receipt,
      env,
      (name, token, body = {}) => workspaceRpc(env, token, name, body),
      context.choices,
    );
  } catch {
    return error("dependency_unavailable", 503);
  }
}
export const action = loader;
