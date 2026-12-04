import { isId } from "./appointment-creation";
import { object, exact } from "./customer-registration";

export const states = [
  "PENDING",
  "ACCEPTED",
  "DECLINED",
  "WITHDRAWN",
  "EXPIRED",
] as const;
export type State = (typeof states)[number];
export const reasons = {
  unavailable_time: "Requested time unavailable",
  cannot_accommodate: "Practice unable to accommodate",
  duplicate: "Duplicate request",
  other: "Other",
} as const;
export type Decision = {
  request_id: string;
  expected: 1;
  decision: "ACCEPTED" | "DECLINED";
  reason: keyof typeof reasons | null;
  operation: string;
};
export type Signed = Decision & { review: string };
export type Row = {
  id: string;
  submitted: string;
  expires: string;
  start_ms: number;
  revision: number;
  state: State;
  participant: string;
  service: string;
  practitioner: string;
  location: string;
  zone: string;
};
export type Assignment = {
  staff_name: string;
  location_name: string;
  service_name: string;
  start_ms: number;
  location_timezone: string;
  duration_minutes: number;
  price_minor_units: number;
  currency: string;
};
export type Detail = {
  id: string;
  state: State;
  revision: number;
  submitted: string;
  expires: string;
  participant: string;
  verified_email: string | null;
  assignment: Assignment;
  questions: {
    id: string;
    revision: number;
    wording: string;
    kind: string;
    rules: { options?: { id: string; label: string }[] };
  }[];
  responses: Record<string, unknown>;
  can_accept: boolean;
  can_decline: boolean;
  appointment: string | null;
};
export type Receipt = {
  recorded: true;
  id: string;
  revision: 2;
  operation: string;
  decision: Decision["decision"];
  reason: Decision["reason"];
  actor: string;
  membership: string;
  at: string;
  appointment: string | null;
  reference: string | null;
};
export const signed = (x: unknown): x is Signed => validDecision(x, true);
export function validDecision(x: unknown, withProof: boolean): boolean {
  return (
    object(x) &&
    exact(x, [
      "request_id",
      "expected",
      "decision",
      "reason",
      "operation",
      ...(withProof ? ["review"] : []),
    ]) &&
    isId(x.request_id) &&
    isId(x.operation) &&
    x.expected === 1 &&
    ((x.decision === "ACCEPTED" && x.reason === null) ||
      (x.decision === "DECLINED" &&
        typeof x.reason === "string" &&
        Object.hasOwn(reasons, x.reason))) &&
    (!withProof ||
      (typeof x.review === "string" && /^[a-f0-9]{64}$/.test(x.review)))
  );
}
const date = (x: unknown) =>
  typeof x === "string" &&
  /^\d{4}-\d{2}-\d{2}T/.test(x) &&
  Number.isFinite(Date.parse(x));
const state = (x: unknown): x is State => states.some((s) => s === x);
function fixedTerms(x: unknown) {
  return (
    object(x) &&
    exact(x, ["minutes", "zone", "price"]) &&
    Number.isSafeInteger(x.minutes) &&
    typeof x.zone === "string" &&
    object(x.price) &&
    exact(x.price, ["display", "minor", "currency"]) &&
    x.price.display === "AMOUNT" &&
    Number.isSafeInteger(x.price.minor) &&
    typeof x.price.currency === "string" &&
    /^[A-Z]{3}$/.test(x.price.currency)
  );
}
function assignment(x: unknown) {
  return (
    object(x) &&
    exact(x, [
      "staff_id",
      "service_id",
      "location_id",
      "start_ms",
      "service_name",
      "staff_name",
      "location_name",
      "practitioner_timezone",
      "location_timezone",
      "price_minor_units",
      "currency",
      "duration_minutes",
      "buffer_before_minutes",
      "buffer_after_minutes",
      "notice_minutes",
      "horizon_days",
      "grid_minutes",
    ]) &&
    [x.staff_id, x.location_id, x.service_id].every(isId) &&
    [
      "service_name",
      "location_name",
      "staff_name",
      "location_timezone",
      "currency",
    ].every((k) => typeof x[k] === "string") &&
    ["start_ms", "duration_minutes", "price_minor_units"].every((k) =>
      Number.isSafeInteger(x[k]),
    )
  );
}
export function validPayload(op: string, x: Record<string, unknown>) {
  if (op === "queue")
    return (
      exact(x, ["filter_state", "before_time", "before_id"]) &&
      state(x.filter_state) &&
      ((x.before_time === null && x.before_id === null) ||
        (date(x.before_time) && isId(x.before_id)))
    );
  if (op === "detail") return exact(x, ["request_id"]) && isId(x.request_id);
  return (
    ["review", "commit", "receipt"].includes(op) &&
    validDecision(x, op !== "review")
  );
}
export function validResult(
  op: string,
  x: unknown,
  input: Record<string, unknown>,
) {
  if (!object(x)) return false;
  if (op === "queue")
    return (
      exact(x, ["items", "more"]) &&
      typeof x.more === "boolean" &&
      Array.isArray(x.items) &&
      x.items.length <= 25 &&
      x.items.every(
        (r) =>
          object(r) &&
          exact(r, [
            "id",
            "submitted",
            "expires",
            "start_ms",
            "revision",
            "state",
            "participant",
            "service",
            "practitioner",
            "location",
            "zone",
          ]) &&
          isId(r.id) &&
          date(r.submitted) &&
          date(r.expires) &&
          Number.isSafeInteger(r.start_ms) &&
          r.state === input.filter_state &&
          r.revision === (r.state === "PENDING" ? 1 : 2) &&
          ["participant", "service", "location", "practitioner", "zone"].every(
            (k) => typeof r[k] === "string",
          ),
      )
    );
  if (op === "receipt" && exact(x, ["recorded"]) && x.recorded === false)
    return true;
  if (x.id !== input.request_id) return false;
  if (op === "detail")
    return (
      exact(x, [
        "id",
        "submitted",
        "expires",
        "start_ms",
        "state",
        "revision",
        "participant",
        "verified_email",
        "verification",
        "respondent",
        "assignment",
        "terms",
        "questions",
        "responses",
        "appointment",
        "can_accept",
        "can_decline",
      ]) &&
      state(x.state) &&
      date(x.submitted) &&
      date(x.expires) &&
      typeof x.participant === "string" &&
      x.verification === "email_possession" &&
      x.respondent === "self" &&
      (x.verified_email === null || typeof x.verified_email === "string") &&
      assignment(x.assignment) &&
      fixedTerms(x.terms) &&
      object(x.responses) &&
      Array.isArray(x.questions) &&
      x.questions.length <= 24 &&
      x.questions.every(
        (q) =>
          object(q) &&
          exact(q, [
            "id",
            "kind",
            "rules",
            "family",
            "wording",
            "required",
            "revision",
          ]) &&
          isId(q.id) &&
          Number.isInteger(q.revision) &&
          typeof q.wording === "string" &&
          object(q.rules),
      ) &&
      typeof x.can_accept === "boolean" &&
      typeof x.can_decline === "boolean" &&
      (x.appointment === null || isId(x.appointment))
    );
  if (
    x.operation !== input.operation ||
    x.decision !== input.decision ||
    x.reason !== input.reason
  )
    return false;
  if (op === "review")
    return (
      exact(x, [
        "id",
        "revision",
        "decision",
        "reason",
        "operation",
        "review",
        "assignment",
        "terms",
        "expires",
      ]) &&
      fixedTerms(x.terms) &&
      x.revision === 1 &&
      typeof x.review === "string" &&
      /^[a-f0-9]{64}$/.test(x.review) &&
      assignment(x.assignment) &&
      date(x.expires)
    );
  return (
    exact(x, [
      "recorded",
      "operation",
      "id",
      "revision",
      "decision",
      "reason",
      "appointment",
      "reference",
      "actor",
      "membership",
      "at",
    ]) &&
    x.recorded === true &&
    x.revision === 2 &&
    isId(x.actor) &&
    isId(x.membership) &&
    date(x.at) &&
    (x.decision === "ACCEPTED"
      ? isId(x.appointment) && typeof x.reference === "string"
      : x.appointment === null && x.reference === null)
  );
}
