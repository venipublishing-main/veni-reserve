import { URL } from "node:url";

const identifier = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const reserved = new Set(
  "book api app www admin auth account login signup development preview playground demo health ready assets static support help booking settings register logout reserve".split(
    " ",
  ),
);
export function parseSelection(raw) {
  if (
    typeof raw !== "string" ||
    raw.length > 512 ||
    !raw.startsWith("/catalogue/") ||
    raw.includes("#")
  )
    return null;
  const url = new URL(raw, "http://127.0.0.1");
  const slug = raw.split("?")[0].slice("/catalogue/".length);
  if (
    slug.length > 63 ||
    !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) ||
    reserved.has(slug)
  )
    return null;
  const fields = {
    slug,
    version: null,
    service: null,
    location: null,
    staff: null,
    automatic: false,
  };
  const seen = new Set();
  for (const [key, value] of url.searchParams) {
    if (
      seen.has(key) ||
      !["version", "service", "location", "staff", "mode"].includes(key)
    )
      return null;
    seen.add(key);
    if (key === "mode") {
      if (value !== "NO_PREFERENCE") return null;
      fields.automatic = true;
    } else {
      if (!identifier.test(value)) return null;
      fields[key] = value;
    }
  }
  if (
    (fields.service && !fields.version) ||
    (fields.location && !fields.service) ||
    ((fields.staff || fields.automatic) && !fields.location) ||
    (fields.staff && fields.automatic)
  )
    return null;
  return fields;
}

const record = (o) => !!o && typeof o === "object" && !Array.isArray(o);
const keys = (o, allowed) =>
  record(o) && Object.keys(o).every((k) => allowed.includes(k));
const text = (s, max) =>
  typeof s === "string" &&
  s.trim().length > 0 &&
  s.length <= max &&
  !/[\p{Cc}<>]/u.test(s);
const optional = (s, max) => s === undefined || text(s, max);
const id = (s) => typeof s === "string" && identifier.test(s);
const options = (list, check) =>
  Array.isArray(list) &&
  list.length <= 64 &&
  list.every((o) => record(o) && id(o.id) && check(o)) &&
  new Set(list.map((o) => o.id)).size === list.length;
const contains = (list, key) => list.some((x) => x.id === key);
function price(p) {
  return (
    p === undefined ||
    (keys(p, ["display"]) && p.display === "ON_REQUEST") ||
    (keys(p, ["display", "minor", "currency"]) &&
      ["AMOUNT", "FROM"].includes(p.display) &&
      Number.isSafeInteger(p.minor) &&
      p.minor >= 0 &&
      typeof p.currency === "string" &&
      /^[A-Z]{3}$/.test(p.currency))
  );
}
function validZone(locale, zone) {
  if (!text(zone, 100)) return false;
  try {
    new Intl.DateTimeFormat(locale, { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}
export function validProjection(o, q) {
  if (
    !keys(o, [
      "version",
      "business",
      "services",
      "locations",
      "staff",
      "noPreference",
      "selection",
    ]) ||
    !id(o.version) ||
    (q.version && q.version !== o.version)
  )
    return false;
  const b = o.business,
    s = o.selection;
  if (
    !keys(b, ["name", "locale", "timezone", "staffSingular", "staffPlural"]) ||
    !text(b.name, 120) ||
    !text(b.locale, 64) ||
    !validZone(b.locale, b.timezone) ||
    !optional(b.staffSingular, 40) ||
    !optional(b.staffPlural, 40) ||
    !!b.staffSingular !== !!b.staffPlural ||
    !keys(s, ["service", "location", "staff", "mode"])
  )
    return false;
  if (
    !options(
      o.services,
      (x) =>
        keys(x, [
          "id",
          "name",
          "description",
          "category",
          "minutes",
          "price",
        ]) &&
        text(x.name, 120) &&
        optional(x.description, 1000) &&
        optional(x.category, 80) &&
        (x.minutes === undefined ||
          (Number.isInteger(x.minutes) &&
            x.minutes > 0 &&
            x.minutes <= 10080)) &&
        price(x.price),
    )
  )
    return false;
  if (
    (s.service ?? null) !== q.service ||
    (s.staff ?? null) !== q.staff ||
    (s.mode ?? null) !==
      (q.automatic ? "NO_PREFERENCE" : q.staff ? "NAMED" : null)
  )
    return false;
  if (!q.service)
    return (
      !s.location &&
      !("locations" in o) &&
      !("staff" in o) &&
      !("noPreference" in o)
    );
  if (
    !contains(o.services, q.service) ||
    !options(
      o.locations,
      (x) =>
        keys(x, ["id", "name", "kind", "description", "timezone"]) &&
        text(x.name, 120) &&
        ["PHYSICAL", "VIRTUAL", "MOBILE", "OTHER"].includes(x.kind) &&
        optional(x.description, 500) &&
        validZone(b.locale, x.timezone),
    )
  )
    return false;
  const expected =
    q.location ?? (o.locations.length === 1 ? o.locations[0].id : null);
  if ((s.location ?? null) !== expected) return false;
  if (!expected) return !("staff" in o) && !("noPreference" in o);
  return (
    contains(o.locations, expected) &&
    typeof o.noPreference === "boolean" &&
    options(
      o.staff,
      (x) =>
        keys(x, ["id", "name", "bio"]) &&
        text(x.name, 120) &&
        optional(x.bio, 1000),
    ) &&
    (!q.staff || contains(o.staff, q.staff)) &&
    (!q.automatic || o.noPreference)
  );
}

export async function catalogue(key, q) {
  const response = await globalThis.fetch(
    "http://127.0.0.1:59421/rest/v1/rpc/reserve_sample_catalogue",
    {
      method: "POST",
      redirect: "error",
      signal: globalThis.AbortSignal.timeout(1500),
      headers: { apikey: key, "Content-Type": "application/json" },
      body: JSON.stringify(q),
    },
  );
  if (!response.ok) return null;
  const dto = await response.json();
  return validProjection(dto, q) ? dto : null;
}
