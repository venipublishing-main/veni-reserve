import { isId } from "./appointment-creation";
import {
  exact,
  fingerprint,
  object,
  profileShape,
  registered,
  registrationKey,
  reviewed,
} from "./customer-registration";
import { privateHeaders } from "./product-access.server";

export async function customerRegistration(
  target: string,
  op: string,
  body: Record<string, unknown>,
  call: (name: string, args: object) => Promise<Response>,
) {
  const json = (v: unknown, status = 200) =>
    Response.json(v, { status, headers: privateHeaders });
  const preview = op === "register-review",
    lookup = op === "register-receipt";
  const valid = lookup
    ? registrationKey(body)
    : isId(body.request_key) &&
      profileShape(body.profile) &&
      (preview
        ? exact(body, ["request_key", "profile", "after_id"]) &&
          (body.after_id === null || isId(body.after_id))
        : op === "register" &&
          exact(body, ["request_key", "profile", "review"]) &&
          fingerprint(body.review));
  if (!valid) return json({ error: "invalid_request" }, 400);
  const name = preview
    ? "review_registration"
    : lookup
      ? "registration_receipt"
      : "register_customer";
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await call(name, { target, ...body }),
      v = await r.json<unknown>();
    if (r.ok) {
      if (
        preview
          ? reviewed(v)
          : registered(v, body.request_key as string) ||
            (lookup &&
              object(v) &&
              exact(v, ["recorded"]) &&
              v.recorded === false)
      )
        return json(v);
      break;
    }
    if (!object(v)) break;
    if (r.status === 401 || r.status === 403)
      return json({ error: "access_denied" }, 403);
    if (v.message === "registration_conflict")
      return json({ error: "registration_conflict" }, 409);
    if (
      r.status === 400 &&
      ["invalid_profile", "invalid_request"].includes(String(v.message))
    )
      return json({ error: v.message }, 400);
    if (!["40001", "40P01"].includes(String(v.code))) break;
  }
  return json({ error: "registration_unconfirmed" }, 503);
}
