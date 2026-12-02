import { isId } from "./appointment-creation";
import { exact, object } from "./customer-registration";

export const modes = {
  INSTANT: "Instant booking",
  APPROVAL_REQUIRED: "Approval required",
  STAFF_ONLY: "Staff only",
} as const;
export type Mode = keyof typeof modes;
export type Setting =
  | { mode: Mode; suspended: boolean }
  | { service: string; mode: Mode | null };
export type Proposal = {
  expected: number;
  request_key: string;
  proposal: Setting;
};
export type Decision = Proposal & { review: string };
export type Review = {
  revision: number;
  previous: Setting;
  proposed: Setting;
  review: string;
};
export type History = {
  revision: number;
  previous: Setting;
  service_id: string | null;
  service_mode: Mode | null;
  default_mode: Mode;
  suspended: boolean;
  actor_user_id: string;
  membership_id: string;
  decided_at: string;
};
export type Config = {
  business: {
    revision: number;
    default_mode: Mode;
    suspended: boolean;
    effective: Mode | "SUSPENDED";
    service_mode: null;
  };
  services: { id: string; name: string; override: Mode | null }[];
  more: boolean;
  history: History[];
};
const mode = (v: unknown): v is Mode =>
  typeof v === "string" && Object.hasOwn(modes, v);
const rev = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 2147483647;
const stamp = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function setting(v: unknown): v is Setting {
  return (
    object(v) &&
    (exact(v, ["service", "mode"])
      ? isId(v.service) && (v.mode === null || mode(v.mode))
      : exact(v, ["suspended", "mode"]) &&
        typeof v.suspended === "boolean" &&
        mode(v.mode))
  );
}
export function same(a: Setting, b: Setting) {
  return (
    a.mode === b.mode &&
    ("service" in a
      ? "service" in b && a.service === b.service
      : "suspended" in b && a.suspended === b.suspended)
  );
}
export function proposal(v: unknown): v is Proposal {
  return (
    object(v) &&
    exact(v, ["expected", "proposal", "request_key"]) &&
    rev(v.expected) &&
    setting(v.proposal) &&
    isId(v.request_key)
  );
}
export function decision(v: unknown): v is Decision {
  if (!object(v)) return false;
  const { review, ...p } = v;
  return stamp(review) && proposal(p);
}
export function configuration(v: unknown): v is Config {
  if (
    !object(v) ||
    !exact(v, ["business", "services", "more", "history"]) ||
    !object(v.business)
  )
    return false;
  const b = v.business;
  return (
    exact(b, [
      "revision",
      "default_mode",
      "suspended",
      "effective",
      "service_mode",
    ]) &&
    rev(b.revision) &&
    mode(b.default_mode) &&
    typeof b.suspended === "boolean" &&
    b.service_mode === null &&
    b.effective === (b.suspended ? "SUSPENDED" : b.default_mode) &&
    typeof v.more === "boolean" &&
    Array.isArray(v.services) &&
    v.services.length <= 20 &&
    v.services.every(
      (s) =>
        object(s) &&
        exact(s, ["id", "name", "override"]) &&
        isId(s.id) &&
        typeof s.name === "string" &&
        (s.override === null || mode(s.override)),
    ) &&
    Array.isArray(v.history) &&
    v.history.length <= 20 &&
    v.history.every(
      (h, i) =>
        object(h) &&
        exact(h, [
          "revision",
          "service_id",
          "previous",
          "default_mode",
          "suspended",
          "service_mode",
          "actor_user_id",
          "membership_id",
          "decided_at",
        ]) &&
        h.revision === Number(b.revision) - i &&
        (h.service_id === null || isId(h.service_id)) &&
        mode(h.default_mode) &&
        (h.service_mode === null || mode(h.service_mode)) &&
        typeof h.suspended === "boolean" &&
        setting(h.previous) &&
        isId(h.actor_user_id) &&
        isId(h.membership_id) &&
        typeof h.decided_at === "string" &&
        Number.isFinite(Date.parse(h.decided_at)),
    )
  );
}
export function reviewed(v: unknown, p: Proposal): v is Review {
  return (
    object(v) &&
    exact(v, ["revision", "review", "previous", "proposed"]) &&
    v.revision === p.expected &&
    stamp(v.review) &&
    setting(v.previous) &&
    setting(v.proposed) &&
    same(v.proposed, p.proposal)
  );
}
export function recorded(v: unknown, d: Decision) {
  return (
    object(v) &&
    exact(v, [
      "recorded",
      "request_key",
      "revision",
      "proposed",
      "previous",
      "actor",
      "membership",
      "at",
    ]) &&
    v.recorded === true &&
    v.request_key === d.request_key &&
    v.revision === d.expected + 1 &&
    setting(v.previous) &&
    setting(v.proposed) &&
    same(v.proposed, d.proposal) &&
    isId(v.actor) &&
    isId(v.membership) &&
    typeof v.at === "string" &&
    Number.isFinite(Date.parse(v.at))
  );
}
export function effective(
  defaultMode: Mode,
  override: Mode | null,
  suspended: boolean,
) {
  return suspended ? "Suspended" : modes[override ?? defaultMode];
}
