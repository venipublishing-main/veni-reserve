import { isId } from "./appointment-creation";
import { exact, object } from "./customer-registration";
import {
  contactReceipt,
  contactReview,
  contacts,
  decision,
  matches,
  profile,
  version,
  type ContactDecision,
} from "./customer-contacts";
import { privateHeaders } from "./product-access.server";

const operations = {
  search: "search_customer_profiles",
  detail: "customer_profile",
  review: "review_contacts",
  commit: "correct_contacts",
  receipt: "contact_receipt",
};
export async function workspaceContacts(
  req: Request,
  target: string,
  op: string,
  call: (name: string, args: object) => Promise<Response>,
) {
  const json = (v: unknown, status = 200) =>
    Response.json(v, { status, headers: privateHeaders });
  if (req.method !== "POST") return json({ error: "method_unavailable" }, 405);
  if (
    !Object.hasOwn(operations, op) ||
    !req.headers.get("Content-Type")?.startsWith("application/json")
  )
    return json({ error: "invalid_request" }, 400);
  const raw = await req.text();
  if (raw.length > 3072) return json({ error: "invalid_request" }, 400);
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_request" }, 400);
  }
  if (!object(v)) return json({ error: "invalid_request" }, 400);
  const { contacts: values, ...journal } = v;
  const valid =
    op === "search"
      ? exact(v, ["search", "after_id"]) &&
        typeof v.search === "string" &&
        v.search.trim().length >= 2 &&
        v.search.length <= 254 &&
        (v.after_id === null || isId(v.after_id))
      : op === "detail"
        ? exact(v, ["customer"]) && isId(v.customer)
        : op === "review"
          ? exact(v, ["customer", "expected", "request_key", "contacts"]) &&
            isId(v.customer) &&
            isId(v.request_key) &&
            version(v.expected) &&
            contacts(values)
          : op === "receipt"
            ? decision(v)
            : decision(journal) && contacts(values);
  if (!valid) return json({ error: "invalid_request" }, 400);
  const name = operations[op as keyof typeof operations];
  for (let attempt = 0; attempt < 3; attempt++) {
    let response: Response, result: unknown;
    try {
      response = await call(name, { target, ...v });
      result = await response.json();
    } catch {
      return json({ error: "transport_unconfirmed" }, 503);
    }
    if (response.ok) {
      const key = journal as ContactDecision;
      const accepted =
        op === "search"
          ? matches(result)
          : op === "detail"
            ? profile(result) && result.customer === v.customer
            : op === "review"
              ? contactReview(result) &&
                result.current.customer === v.customer &&
                result.current.revision === v.expected
              : contactReceipt(result, key) ||
                (op === "receipt" &&
                  object(result) &&
                  exact(result, ["recorded", "obsolete"]) &&
                  result.recorded === false &&
                  typeof result.obsolete === "boolean");
      return accepted
        ? json(result)
        : json({ error: "dependency_unavailable" }, 503);
    }
    if (response.status === 403 || response.status === 401)
      return json({ error: "access_denied" }, 403);
    if (!object(result)) break;
    if (result.code === "40001" || result.code === "40P01") {
      if (attempt === 2) return json({ error: "serialization_exhausted" }, 503);
      continue;
    }
    if (result.code === "57014" || result.message === "database_cancelled")
      return json({ error: "database_cancelled" }, 503);
    if (
      typeof result.message === "string" &&
      [
        "stale_revision",
        "request_conflict",
        "unchanged_contacts",
        "invalid_contacts",
        "invalid_search",
        "invalid_request",
        "profile_unavailable",
      ].includes(result.message)
    )
      return json({ error: result.message }, response.status);
    break;
  }
  return json({ error: "dependency_unavailable" }, 503);
}
