import {
  configuration,
  decision,
  proposal,
  recorded,
  reviewed,
  type Decision,
  type Proposal,
} from "./booking-admission";
import { isId } from "./appointment-creation";
import { exact, object } from "./customer-registration";
import { privateHeaders } from "./product-access.server";

export async function workspaceBookingAdmission(
  request: Request,
  target: string,
  op: string,
  call: (name: string, args: object) => Promise<Response>,
) {
  const reply = (v: unknown, status = 200) =>
    Response.json(v, { status, headers: privateHeaders });
  const invalid = () => reply({ error: "invalid_request" }, 400);
  if (request.method !== "POST")
    return reply({ error: "method_unavailable" }, 405);
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return invalid();
  const raw = await request.text();
  if (raw.length > 2048) return invalid();
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return invalid();
  }
  if (!object(v)) return invalid();
  const read = op === "configuration";
  if (
    !(read
      ? exact(v, ["after_service"]) &&
        (v.after_service === null || isId(v.after_service))
      : op === "review"
        ? proposal(v)
        : ["commit", "receipt"].includes(op) && decision(v))
  )
    return invalid();
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await call(
        read ? "admission_configuration" : "admission_decision",
        read
          ? { target, after_service: v.after_service }
          : { target, review: null, ...v, action: op },
      );
      const data: unknown = await response.json();
      if (response.ok) {
        const valid = read
          ? configuration(data)
          : op === "review"
            ? reviewed(data, v as Proposal)
            : recorded(data, v as Decision) ||
              (op === "receipt" &&
                object(data) &&
                exact(data, ["recorded"]) &&
                data.recorded === false);
        return valid
          ? reply(data)
          : reply({ error: "unverified_response" }, 503);
      }
      if ([401, 403].includes(response.status))
        return reply({ error: "access_denied" }, 403);
      if (object(data)) {
        if (["40001", "40P01"].includes(String(data.code))) continue;
        if (
          [
            "invalid_request",
            "stale_revision",
            "request_conflict",
            "unchanged_policy",
            "set_default_first",
            "service_unavailable",
          ].includes(String(data.message))
        )
          return reply({ error: data.message }, response.status);
      }
      break;
    } catch {
      break;
    }
  }
  return reply({ error: "transport_unconfirmed" }, 503);
}
