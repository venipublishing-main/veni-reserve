import { dateString } from "./day-reader.mjs";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const policies = [
  "booking_terms",
  "cancellation",
  "privacy_notice",
  "service_acknowledgement",
  "required_consent",
  "marketing",
];
const only = (value, keys) => Object.keys(value).every((k) => keys.includes(k));
const printable = (s, max) =>
  typeof s === "string" &&
  s.trim().length > 0 &&
  s.length <= max &&
  ![...s].some((c) => /\p{Cc}/u.test(c) && !"\t\r\n".includes(c));
function validRules({ family, kind, rules, required }) {
  if (!rules || Array.isArray(rules) || typeof rules !== "object") return false;
  if (family === "policy")
    return (
      policies.includes(kind) &&
      only(rules, []) &&
      (kind !== "marketing" || !required)
    );
  if (family !== "question") return false;
  if (["short_text", "long_text"].includes(kind))
    return (
      only(rules, ["maxLength"]) &&
      (rules.maxLength === undefined ||
        (Number.isInteger(rules.maxLength) &&
          rules.maxLength > 0 &&
          rules.maxLength <= (kind === "short_text" ? 160 : 1200)))
    );
  if (["single_choice", "multiple_choice"].includes(kind)) {
    const { options, maxSelections } = rules;
    return (
      only(
        rules,
        kind === "multiple_choice" ? ["options", "maxSelections"] : ["options"],
      ) &&
      Array.isArray(options) &&
      options.length > 0 &&
      options.length <= 12 &&
      options.every(
        (o) =>
          o &&
          only(o, ["id", "label"]) &&
          typeof o.id === "string" &&
          /^[a-z][a-z0-9_-]{0,31}$/.test(o.id) &&
          printable(o.label, 100),
      ) &&
      new Set(options.map((o) => o.id)).size === options.length &&
      (maxSelections === undefined ||
        (Number.isInteger(maxSelections) &&
          maxSelections >= 1 &&
          maxSelections <= options.length))
    );
  }
  if (["number", "date"].includes(kind)) {
    const valid = kind === "date" ? dateString : Number.isFinite;
    return (
      only(rules, ["min", "max"]) &&
      Object.values(rules).every(valid) &&
      (rules.min === undefined ||
        rules.max === undefined ||
        rules.min <= rules.max)
    );
  }
  return ["acknowledgement", "yes_no"].includes(kind) && only(rules, []);
}
export function validForm(form) {
  return (
    !!form &&
    typeof form.onBehalf === "boolean" &&
    ["email", "telephone"].includes(form.contact) &&
    Array.isArray(form.items) &&
    form.items.length <= 24 &&
    new Set(form.items.map((i) => i?.id)).size === form.items.length &&
    form.items.every(
      (i) =>
        i &&
        uuid.test(i.id) &&
        Number.isSafeInteger(i.revision) &&
        i.revision > 0 &&
        typeof i.required === "boolean" &&
        printable(i.wording, 1200) &&
        validRules(i),
    )
  );
}
export const field = (i) => "item_" + i.id + "_" + i.revision;
export class InvalidForm extends Error {}
const invalid = (message) => {
  throw new InvalidForm(message);
};
export function one(params, k) {
  const values = params.getAll(k);
  if (values.length > 1) invalid("A field was submitted more than once.");
  return values[0] ?? "";
}
export function allowFields(params, names) {
  const allowed = new Set(["nonce", "action", ...names]);
  if ([...params.keys()].some((k) => !allowed.has(k)))
    invalid("The form contains an unexpected field. Review the current form.");
}
export function details(params, form) {
  allowFields(params, [
    "mode",
    "first",
    "last",
    form.contact,
    ...(form.onBehalf
      ? ["participantFirst", "participantLast", "relationship"]
      : []),
  ]);
  const mode = one(params, "mode");
  if (mode !== "self" && !(mode === "other" && form.onBehalf))
    invalid("Choose an available booking arrangement.");
  function name(key) {
    const n = one(params, key).trim().normalize("NFC");
    if (!printable(n, 80) || /[\r\n\t]/.test(n))
      invalid(
        "Enter a first name and surname of up to 80 characters for each person.",
      );
    return n;
  }
  const result = { mode, first: name("first"), last: name("last") };
  let contact = one(params, form.contact).trim();
  if (form.contact === "email") {
    contact = contact.toLowerCase();
    if (contact.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact))
      invalid("Enter a valid booking email address.");
  } else {
    contact = contact.replace(/[ ()-]/g, "");
    if (!/^\+[1-9]\d{6,14}$/.test(contact))
      invalid("Enter a telephone number with its international calling code.");
  }
  result[form.contact] = contact;
  if (mode === "other") {
    result.participantFirst = name("participantFirst");
    result.participantLast = name("participantLast");
    result.relationship = one(params, "relationship");
    if (
      !["parent", "guardian", "carer", "assistant", "other"].includes(
        result.relationship,
      )
    )
      invalid("Select your claimed relationship to the participant.");
  } else if (
    ["participantFirst", "participantLast", "relationship"].some((k) =>
      one(params, k),
    )
  )
    invalid("Clear the other participant fields for a self-booking.");
  return result;
}
export function answers(params, form) {
  allowFields(params, form.items.map(field));
  const result = {};
  for (const i of form.items) {
    const key = field(i),
      all = params.getAll(key),
      r = i.rules;
    if (i.kind !== "multiple_choice") one(params, key);
    if (all.length > 12 || new Set(all).size !== all.length)
      invalid("A choice was repeated or exceeds the selection limit.");
    if (!all.length || (all.length === 1 && !all[0].trim())) {
      if (i.required)
        invalid("Complete each required question and acknowledgement.");
      continue;
    }
    let value = all[0].trim();
    if (
      i.family === "policy" ||
      i.kind === "acknowledgement" ||
      i.kind === "yes_no"
    ) {
      if (
        !["yes", "no"].includes(value) ||
        (i.required && i.kind !== "yes_no" && value !== "yes")
      )
        invalid("Give an explicit choice for the applicable acknowledgement.");
      value = value === "yes";
    } else if (i.kind.endsWith("_text")) {
      if (
        !printable(value, r.maxLength ?? (i.kind === "short_text" ? 160 : 1200))
      )
        invalid(
          "An answer exceeds its permitted text length or contains invalid characters.",
        );
    } else if (i.kind.endsWith("_choice")) {
      if (
        all.some((v) => !r.options.some((o) => o.id === v)) ||
        all.length > (r.maxSelections ?? 12)
      )
        invalid("Choose only available options within the selection limit.");
      value =
        i.kind === "single_choice"
          ? all[0]
          : r.options.filter((o) => all.includes(o.id)).map((o) => o.id);
    } else {
      if (i.kind === "number") {
        if (!/^-?\d{1,15}(?:\.\d{1,8})?$/.test(value))
          invalid("Enter a valid number.");
        value = Number(value);
      } else if (!dateString(value)) invalid("Enter a valid calendar date.");
      if (
        (r.min !== undefined && value < r.min) ||
        (r.max !== undefined && value > r.max)
      )
        invalid("An answer falls outside its permitted range.");
    }
    result[key] = value;
  }
  return result;
}
export function retainAnswers(previous, form) {
  return Object.fromEntries(
    form.items
      .map(field)
      .filter((k) => Object.hasOwn(previous, k))
      .map((k) => [k, previous[k]]),
  );
}
