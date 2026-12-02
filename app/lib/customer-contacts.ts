import { isId } from "./appointment-creation";
import { exact, fingerprint, object } from "./customer-registration";

export type Contacts = { email: string | null; telephone: string | null };
export type CustomerProfile = Contacts & {
  customer: string;
  given_name: string;
  surname: string;
  revision: number;
};
export type ContactDecision = {
  customer: string;
  expected: number;
  request_key: string;
  review: string;
};
export type ContactReview = {
  current: CustomerProfile;
  proposed: Contacts;
  review: string;
};
export type ContactReceipt = {
  customer: string;
  request_key: string;
  revision: number;
  changed_at: string;
  email_changed: boolean;
  telephone_changed: boolean;
};
export type CustomerChoice = {
  id: string;
  label: string;
  phone_suffix: string | null;
};
export const version = (x: unknown): x is number =>
  typeof x === "number" && Number.isSafeInteger(x) && x > 0 && x <= 2147483647;
const contactPair = (v: Record<string, unknown>) =>
  (v.email === null || typeof v.email === "string") &&
  (v.telephone === null || typeof v.telephone === "string");
export function contacts(v: unknown): v is Contacts {
  return object(v) && exact(v, ["email", "telephone"]) && contactPair(v);
}
export function profile(v: unknown): v is CustomerProfile {
  return (
    object(v) &&
    exact(v, [
      "customer",
      "given_name",
      "surname",
      "revision",
      "email",
      "telephone",
    ]) &&
    isId(v.customer) &&
    version(v.revision) &&
    typeof v.given_name === "string" &&
    typeof v.surname === "string" &&
    contactPair(v)
  );
}
export function decision(v: unknown): v is ContactDecision {
  return (
    object(v) &&
    exact(v, ["customer", "expected", "request_key", "review"]) &&
    isId(v.customer) &&
    isId(v.request_key) &&
    version(v.expected) &&
    fingerprint(v.review)
  );
}
export function matches(v: unknown): v is CustomerChoice[] {
  return (
    Array.isArray(v) &&
    v.length <= 10 &&
    v.every(
      (x) =>
        object(x) &&
        exact(x, ["id", "label", "phone_suffix"]) &&
        isId(x.id) &&
        typeof x.label === "string" &&
        (x.phone_suffix === null ||
          (typeof x.phone_suffix === "string" &&
            /^\d{4}$/.test(x.phone_suffix))),
    )
  );
}
export function contactReview(v: unknown): v is ContactReview {
  return (
    object(v) &&
    exact(v, ["current", "proposed", "review"]) &&
    profile(v.current) &&
    contacts(v.proposed) &&
    fingerprint(v.review)
  );
}
export function contactReceipt(
  v: unknown,
  d: ContactDecision,
): v is ContactReceipt {
  return (
    object(v) &&
    exact(v, [
      "customer",
      "request_key",
      "revision",
      "changed_at",
      "email_changed",
      "telephone_changed",
    ]) &&
    v.customer === d.customer &&
    v.request_key === d.request_key &&
    v.revision === d.expected + 1 &&
    typeof v.changed_at === "string" &&
    Number.isFinite(Date.parse(v.changed_at)) &&
    typeof v.email_changed === "boolean" &&
    typeof v.telephone_changed === "boolean" &&
    (v.email_changed || v.telephone_changed)
  );
}
