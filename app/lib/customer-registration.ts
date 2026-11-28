import { isId } from "./appointment-creation";

export type Profile = {
  given_name: string;
  surname: string;
  email: string | null;
  telephone: string | null;
};
export type RegistrationKey = { request_key: string; review: string };
export type RegistrationReceipt = {
  customer_id: string;
  request_key: string;
  registered_at: string;
};
export type Match = {
  id: string;
  label: string;
  phone_suffix: string | null;
  name_match: boolean;
  email_match: boolean;
  phone_match: boolean;
};
export type RegistrationReview = {
  profile: Profile;
  review: string;
  matches: Match[] | null;
};
export const fingerprint = (v: unknown): v is string =>
  typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
export function object(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
export function exact(v: Record<string, unknown>, keys: string[]) {
  return (
    Object.keys(v).length === keys.length &&
    keys.every((k) => Object.hasOwn(v, k))
  );
}
export function profileShape(v: unknown): v is Profile {
  return (
    object(v) &&
    exact(v, ["given_name", "surname", "email", "telephone"]) &&
    typeof v.given_name === "string" &&
    typeof v.surname === "string" &&
    (v.email === null || typeof v.email === "string") &&
    (v.telephone === null || typeof v.telephone === "string")
  );
}
export function registrationKey(v: unknown): v is RegistrationKey {
  return (
    object(v) &&
    exact(v, ["request_key", "review"]) &&
    isId(v.request_key) &&
    fingerprint(v.review)
  );
}
export function registered(v: unknown, key: string): v is RegistrationReceipt {
  return (
    object(v) &&
    exact(v, ["customer_id", "request_key", "registered_at"]) &&
    isId(v.customer_id) &&
    v.request_key === key &&
    typeof v.registered_at === "string" &&
    Number.isFinite(Date.parse(v.registered_at))
  );
}
export function reviewed(v: unknown): v is RegistrationReview {
  return (
    object(v) &&
    exact(v, ["profile", "review", "matches"]) &&
    profileShape(v.profile) &&
    fingerprint(v.review) &&
    (v.matches === null ||
      (Array.isArray(v.matches) &&
        v.matches.length <= 10 &&
        v.matches.every(
          (m) =>
            object(m) &&
            exact(m, [
              "id",
              "label",
              "phone_suffix",
              "name_match",
              "email_match",
              "phone_match",
            ]) &&
            isId(m.id) &&
            typeof m.label === "string" &&
            (m.phone_suffix === null ||
              (typeof m.phone_suffix === "string" &&
                /^[0-9]{4}$/.test(m.phone_suffix))) &&
            [m.name_match, m.phone_match, m.email_match].every(
              (b) => typeof b === "boolean",
            ),
        )))
  );
}
