import { privateHeaders } from "./product-access.server";

// Callers choose a workspace operation. Only the Worker supplies the tenant.
const operations = {
  impacts: ["review_impacts", ["after_start","after_id","followups"]],
  followup: ["record_followup", ["visit","expected","basis","disposition","operation"]],
  team: [
    "practice_team",
    ["action", "member", "email", "role_code", "code", "request_key"],
  ],
  form: [
    "practice_form",
    ["service", "item", "expected", "operation_id", "definition"],
  ],
  week: ["read_practitioner_schedule", ["practitioner"]],
  "save-week": [
    "save_practitioner_schedule",
    ["practitioner", "expected", "week"],
  ],
  day: ["read_availability_day", ["practitioner", "location", "on_date"]],
  exception: [
    "save_dated_exception",
    [
      "entry",
      "practitioner",
      "location",
      "on_date",
      "opens",
      "closes",
      "expected",
      "cancel",
    ],
  ],
  extra: [
    "save_extra_availability",
    [
      "entry",
      "practitioner",
      "on_date",
      "opens",
      "closes",
      "expected",
      "cancel",
    ],
  ],
  defaults: ["read_booking_defaults", []],
  "save-defaults": ["save_booking_defaults", ["expected", "notice", "horizon"]],
  grace: ["read_no_show_grace", []],
  "save-grace": ["save_no_show_grace", ["expected", "minutes"]],
  sources: [
    "practice_sources",
    [
      "practitioner",
      "site",
      "service",
      "requirements",
      "expected",
      "operation_id",
    ],
  ],
} as const;

export async function practiceConfiguration(
  request: Request,
  tenant: string,
  operation: string,
  rpc: (name: string, args: object) => Promise<Response>,
) {
  const error = (code: string, status: number) =>
    Response.json({ error: code }, { status, headers: privateHeaders });
  if (request.method !== "POST") return error("method_unavailable", 405);
  if (!Object.hasOwn(operations, operation))
    return error("operation_unavailable", 404);
  const [routine, fields] = operations[operation as keyof typeof operations];
  const body: unknown = await request.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    Array.isArray(body) ||
    Object.keys(body).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(body, field))
  )
    return error("invalid_input", 422);
  if (operation === "team" && "action" in body && body.action === "accept")
    return error("invalid_input", 422);
  const response = await rpc(routine, { ...body, target: tenant });
  if (response.ok)
    return Response.json(await response.json(), { headers: privateHeaders });
  if ([401, 403].includes(response.status)) return error("access_denied", 403);
  if (response.status === 409) return error("revision_conflict", 409);
  if ([400, 422].includes(response.status)) return error("invalid_input", 422);
  return error("unconfirmed", 503);
}
