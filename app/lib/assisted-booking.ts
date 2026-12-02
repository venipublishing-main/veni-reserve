import { tenantIdPattern } from "./workspace-context";

export const channels = ["telephone", "in_person"] as const;
export type CaptureChannel = (typeof channels)[number];
export type ResponseValue = boolean | string | number | string[];
export type BookingItem = {
  id: string;
  revision: number;
  family: "question" | "policy";
  kind: string;
  required: boolean;
  wording: string;
  channels: CaptureChannel[];
  rules: {
    options?: { id: string; label: string }[];
    maxLength?: number;
    maxSelections?: number;
    min?: string | number;
    max?: string | number;
  };
};
export type BookingForm = {
  version: string;
  contact: "email" | "telephone" | null;
  items: BookingItem[];
};
export type AssistedCapture = {
  version: string;
  channel: CaptureChannel;
  destination: string;
  responses: { key: string; value: ResponseValue }[];
};
export const itemKey = (i: BookingItem) => "item_" + i.id + "_" + i.revision;
export const assistedProof = /^3\.[0-9]{1,12}(?:\.[0-9a-f]{64}){3}$/;
export function bookingForm(input: unknown): BookingForm | null {
  if (!input || typeof input !== "object") return null;
  const f = input as BookingForm;
  if (
    typeof f.version !== "string" ||
    !/^[a-f0-9]{64}$/.test(f.version) ||
    !Array.isArray(f.items) ||
    f.items.length > 24 ||
    !(
      f.contact === "email" ||
      f.contact === "telephone" ||
      (!f.items.length && f.contact === null)
    )
  )
    return null;
  const items: BookingItem[] = [];
  for (const i of f.items) {
    if (
      !i ||
      typeof i.id !== "string" ||
      !tenantIdPattern.test(i.id) ||
      !Number.isSafeInteger(i.revision) ||
      i.revision < 1 ||
      typeof i.wording !== "string" ||
      i.wording.length > 1200 ||
      typeof i.required !== "boolean" ||
      !Array.isArray(i.channels) ||
      !i.channels.every((c) => channels.includes(c)) ||
      !i.rules ||
      typeof i.rules !== "object" ||
      !["question", "policy"].includes(i.family) ||
      !(
        i.family === "policy"
          ? [
              "booking_terms",
              "cancellation",
              "privacy_notice",
              "service_acknowledgement",
              "required_consent",
            ]
          : [
              "yes_no",
              "acknowledgement",
              "short_text",
              "long_text",
              "single_choice",
              "multiple_choice",
              "number",
              "date",
            ]
      ).includes(i.kind)
    )
      return null;
    const rules: BookingItem["rules"] = {};
    if (i.rules.options !== undefined) {
      if (
        !Array.isArray(i.rules.options) ||
        i.rules.options.length > 12 ||
        !i.rules.options.every(
          (o) => o && typeof o.id === "string" && typeof o.label === "string",
        )
      )
        return null;
      rules.options = i.rules.options.map(({ id, label }) => ({ id, label }));
    }
    for (const k of ["maxLength", "maxSelections"] as const)
      if (typeof i.rules[k] === "number") rules[k] = i.rules[k];
    for (const k of ["min", "max"] as const)
      if (typeof i.rules[k] === "number" || typeof i.rules[k] === "string")
        rules[k] = i.rules[k];
    items.push({
      id: i.id,
      revision: i.revision,
      family: i.family,
      kind: i.kind,
      required: i.required,
      wording: i.wording,
      channels: i.channels,
      rules,
    });
  }
  return { version: f.version, contact: f.contact, items };
}
