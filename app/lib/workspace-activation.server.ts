import { privateHeaders } from "./product-access.server";
import { tenantIdPattern } from "./workspace-context";
const commands = new Set(["apply", "activate", "open", "withdraw", "return", "resubmit"]);
const displayErrors = new Set([
  "release_capacity",
  "operating_limits",
  "configure_scheduling",
  "two_receptionists_required",
  "eligibility_required",
]);
export async function workspaceActivation(
  request: Request,
  target: string,
  call: (name: string, args: object) => Promise<Response>,
) {
  const reply = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: privateHeaders });
  let body: Record<string, unknown> = {
    action: "status",
    label: null,
    account_id: null,
    first_seat: null,
    second_seat: null,
    operation: null,
  };
  if (request.method === "POST") {
    const raw = await request.text();
    if (raw.length > 2048) return reply({ error: "invalid_input" }, 422);
    let data;
    try {
      data = JSON.parse(raw);
    } catch {
      return reply({ error: "invalid_input" }, 422);
    }
    if (
      !data ||
      typeof data !== "object" ||
      Object.keys(data).sort().join() !== Object.keys(body).sort().join() ||
      !commands.has(data.action) ||
      typeof data.operation !== "string" ||
      !tenantIdPattern.test(data.operation) ||
      (data.action === "apply"
        ? typeof data.label !== "string" ||
          !data.label.trim() ||
          data.label.length > 120
        : data.label !== null) ||
      (data.account_id !== null &&
        (data.action !== "apply" ||
          typeof data.account_id !== "string" ||
          !tenantIdPattern.test(data.account_id))) ||
      [data.first_seat, data.second_seat].some((s) =>
        data.action === "open"
          ? typeof s !== "string" || !tenantIdPattern.test(s)
          : s !== null,
      )
    )
      return reply({ error: "invalid_input" }, 422);
    body = data;
  } else if (request.method !== "GET")
    return reply({ error: "method_unavailable" }, 405);
  const response =
    body.action === "activate"
      ? await call("activate_private_workspace", {
          target,
          operation: body.operation,
        })
      : await call("workspace_setup", { ...body, target });
  if (response.ok) return reply(await response.json());
  const detail = await response
    .json<{ message?: string }>()
    .catch(() => ({ message: "" }));
  return reply(
    {
      error: displayErrors.has(detail.message ?? "")
        ? detail.message
        : "setup_unavailable",
    },
    [400, 403, 409, 422].includes(response.status) ? response.status : 503,
  );
}
