import { privateHeaders } from "./product-access.server";
import { object } from "./customer-registration";
import { validPayload, validResult } from "./reception-requests";

export async function workspaceRequests(
  request: Request,
  target: string,
  op: string,
  call: (name: string, args: object, budget: number) => Promise<Response>,
) {
  const reply = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: privateHeaders });
  if (request.method !== "POST")
    return reply({ error: "method_unavailable" }, 405);
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return reply({ error: "invalid_request" }, 400);
  const raw = await request.text();
  let input: unknown;
  try {
    if (raw.length <= 2048) input = JSON.parse(raw);
  } catch {
    return reply({ error: "invalid_request" }, 400);
  }
  if (!object(input) || !validPayload(op, input))
    return reply({ error: "invalid_request" }, 400);
  const read = op === "detail" || op === "queue";
  const args = read
    ? { ...input, target }
    : { review: null, ...input, target, action: op };
  const deadline = Date.now() + 5000;
  for (let n = 0; n < 3 && Date.now() < deadline; n++) {
    try {
      const response = await call(
        read ? "request_" + op : "request_decision",
        args,
        Math.max(1, deadline - Date.now()),
      );
      const body: unknown = await response.json();
      if (response.ok)
        return validResult(op, body, input)
          ? reply(body)
          : reply({ error: "unverified_response" }, 503);
      if (response.status === 401 || response.status === 403)
        return reply({ error: "access_denied" }, 403);
      if (object(body)) {
        if (["40001", "40P01"].includes(String(body.code))) continue;
        if (
          ["PT400", "PT404", "PT409"].includes(String(body.code)) &&
          typeof body.message === "string" &&
          /^[a-z_]{1,64}$/.test(body.message)
        )
          return reply({ error: body.message }, response.status);
      }
      break;
    } catch {
      break;
    }
  }
  return reply({ error: "transport_unconfirmed" }, 503);
}
