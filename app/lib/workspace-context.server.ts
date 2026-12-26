import type { AccountBindings } from "./reserve-account.server";
import { privateHeaders } from "./product-access.server";
import {
  tenantIdPattern,
  type TenantChoice,
  type WorkspaceContext,
} from "./workspace-context";

export const contextError = (error: string, status: number) =>
  Response.json({ error }, { status, headers: privateHeaders });
export function workspaceRpc(
  env: AccountBindings,
  token: string,
  name: string,
  body: object = {},
  timeoutMs = 5000,
  correlation?: string,
  internalHeaders?: Record<string,string>,
) {
  return fetch(env.SUPABASE_URL + "/rest/v1/rpc/reserve_" + name, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      ...internalHeaders,
      ...(["list_tenant_staff", "save_tenant_staff"].includes(name)
        ? { "X-Reserve-Staff-Colour": "1" } : {}),
      ...(correlation ? {"X-Reserve-Request":correlation} : {}),
      apikey: env.SUPABASE_PUBLISHABLE_KEY!,
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}
function identity(value: TenantChoice): TenantChoice {
  if (
    !tenantIdPattern.test(value.id) ||
    !["SETUP", "ACTIVE", "SUSPENDED", "ARCHIVED"].includes(value.status) ||
    !(value.name === null || typeof value.name === "string")
  )
    throw Error("Invalid identity");
  return { id: value.id, status: value.status, name: value.name };
}
export async function resolveWorkspace(
  env: AccountBindings,
  token: string,
  target: string | null,
  rpc = workspaceRpc,
): Promise<WorkspaceContext | Response> {
  try {
    const res = await rpc(env, token, "workspace_context", { target });
    if (!res.ok) return contextError("dependency_unavailable", 503);
    const result = (await res.json()) as WorkspaceContext & { error?: string };
    if (result.error === "access_denied")
      return contextError("access_denied", 403);
    if (result.error === "tenant_unavailable")
      return contextError("tenant_unavailable", 404);
    const choices = result.choices.map(identity),
      selected = result.selected;
    const expected = target ?? (choices.length === 1 ? choices[0].id : null);
    if (selected === null && expected === null)
      return { choices, selected: null };
    if (
      !selected ||
      selected.id !== expected ||
      !choices.some(
        (c) =>
          c.id === selected.id &&
          c.status === selected.status &&
          c.name === selected.name,
      ) ||
      !Array.isArray(selected.capabilities) ||
      !selected.capabilities.every((c) => typeof c === "string") ||
      ![
        selected.timezone,
        selected.locale,
        selected.currency,
        selected.staffPlural,
      ].every((v) => v === null || typeof v === "string")
    )
      return contextError("dependency_unavailable", 503);
    return {
      choices,
      selected: {
        ...identity(selected),
        capabilities: selected.capabilities,
        timezone: selected.timezone,
        locale: selected.locale,
        currency: selected.currency,
        staffPlural: selected.staffPlural,
      },
    };
  } catch {
    return contextError("dependency_unavailable", 503);
  }
}
