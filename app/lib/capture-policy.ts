import { isId } from "./appointment-creation";
import { exact, object } from "./customer-registration";

export const purposes = {
  booking_terms: "Booking terms",
  cancellation: "Cancellation policy",
  privacy_notice: "Privacy notice",
  required_consent: "Required consent",
  service_acknowledgement: "Service acknowledgement",
};
export const channels = { in_person: "In person", telephone: "Telephone" };
export const matrix = Object.keys(purposes)
  .flatMap((p) => Object.keys(channels).map((c) => p + "." + c))
  .sort();
export function routeLabel(route: string) {
  const [p, c] = route.split(".");
  return (
    purposes[p as keyof typeof purposes] +
    " · " +
    channels[c as keyof typeof channels]
  );
}
export function routeList(v: unknown): v is string[] {
  return (
    Array.isArray(v) &&
    v.length <= 10 &&
    v.every((r) => matrix.includes(r)) &&
    new Set(v).size === v.length
  );
}
export function sameRoutes(a: string[], b: string[]) {
  return a.length === b.length && a.every((r) => b.includes(r));
}
const revision = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 2147483647;
const proof = (v: unknown): v is string =>
  typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
export type Proposal = {
  expected: number;
  request_key: string;
  routes: string[];
};
export type Decision = Proposal & { review: string };
export function proposal(v: unknown): v is Proposal {
  return (
    object(v) &&
    exact(v, ["expected", "request_key", "routes"]) &&
    revision(v.expected) &&
    isId(v.request_key) &&
    routeList(v.routes)
  );
}
export function decision(v: unknown): v is Decision {
  if (!object(v)) return false;
  const { review, ...rest } = v;
  return proof(review) && proposal(rest);
}
export type History = {
  revision: number;
  previous_revision: number;
  previous_routes: string[];
  resulting_routes: string[];
  actor_user_id: string;
  membership_id: string;
  decided_at: string;
};
export type Configuration = {
  revision: number;
  routes: string[];
  approved: string[];
  actions: string[];
  history: History[];
};
const instant = (v: unknown) =>
  typeof v === "string" && Number.isFinite(Date.parse(v));
export function configuration(v: unknown): v is Configuration {
  return (
    object(v) &&
    exact(v, ["revision", "routes", "approved", "actions", "history"]) &&
    revision(v.revision) &&
    routeList(v.routes) &&
    sameRoutes(v.routes, matrix) &&
    routeList(v.approved) &&
    Array.isArray(v.actions) &&
    v.actions.join(",") === "approve,withdraw" &&
    Array.isArray(v.history) &&
    v.history.length <= 20 &&
    v.history.every(
      (h, i) =>
        object(h) &&
        exact(h, [
          "revision",
          "previous_revision",
          "previous_routes",
          "resulting_routes",
          "actor_user_id",
          "membership_id",
          "decided_at",
        ]) &&
        h.revision === Number(v.revision) - i &&
        h.previous_revision === Number(h.revision) - 1 &&
        isId(h.actor_user_id) &&
        isId(h.membership_id) &&
        routeList(h.previous_routes) &&
        routeList(h.resulting_routes) &&
        instant(h.decided_at),
    )
  );
}
export type Review = {
  previous: string[];
  proposed: string[];
  revision: number;
  review: string;
};
export function reviewed(v: unknown, p: Proposal): v is Review {
  return (
    object(v) &&
    exact(v, ["previous", "proposed", "revision", "review"]) &&
    proof(v.review) &&
    v.revision === p.expected &&
    routeList(v.previous) &&
    routeList(v.proposed) &&
    sameRoutes(v.proposed, p.routes) &&
    !sameRoutes(v.previous, p.routes)
  );
}
export function recorded(v: unknown, p: Decision) {
  return (
    object(v) &&
    exact(v, [
      "recorded",
      "revision",
      "request_key",
      "previous",
      "approved",
      "actor",
      "membership",
      "at",
    ]) &&
    v.recorded === true &&
    v.request_key === p.request_key &&
    v.revision === p.expected + 1 &&
    routeList(v.previous) &&
    routeList(v.approved) &&
    sameRoutes(v.approved, p.routes) &&
    isId(v.actor) &&
    isId(v.membership) &&
    instant(v.at)
  );
}
