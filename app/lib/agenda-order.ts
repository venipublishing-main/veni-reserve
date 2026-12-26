export const fields = ["time", "customer", "service", "practitioner", "status"] as const;
export type Field = (typeof fields)[number];
export type Order = `${Field}.${"asc" | "desc"}`;
export const initialOrder: Order = "time.asc";
export const isOrder = (value: unknown): value is Order =>
  fields.some((f) => value === f + ".asc" || value === f + ".desc");

export function selectOrder(previous: Order, field: Field): Order {
  return previous === field + ".asc" ? `${field}.desc` : `${field}.asc`;
}

export function returnOrder(q: URLSearchParams): Order {
  const value = q.get("sort") + "." + q.get("direction");
  return isOrder(value) ? value : initialOrder;
}

export function parameters(order: Order) {
  const [sort, direction] = order.split(".");
  return { sort, direction };
}

const validBoundary = (x: unknown): x is string => typeof x === "string" && /^[a-f0-9]{64}$/.test(x);

// Strip negotiation fields before the legacy RPC parameter validator.
// No browser header is forwarded into the provider request.
export function agendaRequest(params: URLSearchParams, calendar: boolean) {
  const q = new URLSearchParams(params);
  const headers: Record<string, string> = {};
  if (!q.has("sort") && !q.has("direction") && !q.has("boundary")) return { q, headers, order: null };
  const order = q.get("sort") + "." + q.get("direction");
  const boundary = q.get("boundary");
  if (
    !isOrder(order) ||
    q.getAll("sort").length !== 1 ||
    q.getAll("direction").length !== 1 ||
    (calendar && q.get("span") !== "7") ||
    q.has("id") !== (boundary !== null) ||
    q.getAll("boundary").length > 1 ||
    (boundary !== null && !validBoundary(boundary))
  )
    return null;
  headers["X-Reserve-Order"] = order;
  if (boundary) headers["X-Reserve-Boundary"] = boundary;
  for (const field of ["sort", "direction", "boundary"]) q.delete(field);
  return { q, headers, order };
}

export function projectOrder(page: {
  order?: unknown;
  boundary?: unknown;
  more: boolean;
  items: unknown[];
}) {
  if (page.order === undefined && page.boundary === undefined) return {};
  if (!isOrder(page.order)) throw Error("Invalid agenda order");
  if (!page.more) return { order: page.order };
  if (page.items.length !== 25 || !validBoundary(page.boundary)) throw Error("Invalid continuation");
  return { order: page.order, boundary: page.boundary };
}
