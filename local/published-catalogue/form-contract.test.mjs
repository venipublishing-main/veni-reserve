import { it, expect } from "vitest";
import { URLSearchParams } from "node:url";
import { randomUUID } from "node:crypto";
import {
  answers,
  details,
  field,
  validForm,
  retainAnswers,
} from "./form-contract.mjs";
const id = randomUUID(),
  opts = {
    options: [
      { id: "a", label: "First" },
      { id: "b", label: "Second" },
    ],
  };
function form(kind, rules = {}, required = true, family = "question") {
  return {
    onBehalf: false,
    contact: "email",
    items: [
      {
        id,
        revision: 1,
        wording: "Synthetic requirement",
        family,
        kind,
        required,
        rules,
      },
    ],
  };
}
function capture(f, ...values) {
  const p = new URLSearchParams();
  const key = field(f.items[0]);
  values.forEach((v) => p.append(key, v));
  return answers(p, f)[key];
}
it.each([
  ["short_text", {}, [" hi "], "hi"],
  ["long_text", {}, ["longer"], "longer"],
  ["single_choice", opts, ["b"], "b"],
  ["multiple_choice", opts, ["b", "a"], ["a", "b"]],
  ["yes_no", {}, ["no"], false],
  ["number", { min: 2, max: 5 }, ["2"], 2],
  ["date", { max: "2028-02-29" }, ["2028-02-29"], "2028-02-29"],
  ["acknowledgement", {}, ["yes"], true],
])(
  "validates %s against the presented revision",
  (kind, rules, values, expected) => {
    const f = form(kind, rules);
    expect(validForm(f)).toBe(true);
    expect(capture(f, ...values)).toEqual(expected);
  },
);
it.each([
  ["short_text", { maxLength: 2 }, ["123"]],
  ["long_text", {}, ["x".repeat(1201)]],
  ["single_choice", opts, ["unknown"]],
  ["single_choice", opts, ["a", "b"]],
  ["multiple_choice", opts, ["a", "a"]],
  ["multiple_choice", { ...opts, maxSelections: 1 }, ["a", "b"]],
  ["number", {}, ["1e5"]],
  ["number", { max: 2 }, ["3"]],
  ["date", {}, ["2027-02-29"]],
  ["date", { min: "2027-02-01" }, ["2027-01-31"]],
  ["acknowledgement", {}, ["no"]],
  ["yes_no", {}, []],
])("rejects invalid %s values", (kind, rules, values) =>
  expect(() => capture(form(kind, rules), ...values)).toThrow(),
);
it("accepts optional unanswered and explicit refusal as different choices", () => {
  const f = form("marketing", {}, false, "policy");
  expect(capture(f)).toBeUndefined();
  expect(capture(f, "no")).toBe(false);
});
it("requires actual acknowledgement of a required policy", () =>
  expect(() =>
    capture(form("privacy_notice", {}, true, "policy"), "no"),
  ).toThrow());
it("rejects unsupported requirements, invalid bounds and malformed configuration", () => {
  for (const f of [
    form("unknown"),
    form("short_text", { maxLength: 0 }),
    form("number", { min: 4, max: 2 }),
    form("single_choice", { options: [] }),
    form("marketing", {}, true, "policy"),
  ])
    expect(validForm(f)).toBe(false);
});
it("drops foreign and stale field identities", () => {
  const f = form("yes_no"),
    key = field(f.items[0]);
  expect(() => answers(new URLSearchParams({ foreign: "yes" }), f)).toThrow();
  expect(retainAnswers({ [key]: false, foreign: true }, f)).toEqual({
    [key]: false,
  });
  f.items[0].revision++;
  expect(retainAnswers({ [key]: true }, f)).toEqual({});
});
const person = {
  mode: "self",
  first: " Ada ",
  last: "Clay",
  email: " Ada@EXAMPLE.INVALID ",
};
it("collects a single normalized destination", () =>
  expect(details(new URLSearchParams(person), form("date")).email).toBe(
    "ada@example.invalid",
  ));
it("normalizes international telephone and rejects unrelated fields", () => {
  const p = new URLSearchParams({
    first: "Ada",
    last: "Clay",
    mode: "self",
    telephone: "+27 (11) 555-0100",
  });
  const f = { contact: "telephone", onBehalf: false };
  expect(details(p, f).telephone).toBe("+27115550100");
  p.set("email", "extra");
  expect(() => details(p, f)).toThrow();
});
it("enforces explicit tenant permission for booking on behalf", () =>
  expect(() =>
    details(new URLSearchParams({ ...person, mode: "other" }), form("date")),
  ).toThrow());
it("retains a scoped relationship claim for a separate recipient", () => {
  const f = { ...form("date"), onBehalf: true };
  const p = new URLSearchParams({
    ...person,
    mode: "other",
    participantFirst: "Jo",
    participantLast: "Clay",
    relationship: "carer",
  });
  expect(details(p, f).relationship).toBe("carer");
  p.set("mode", "self");
  expect(() => details(p, f)).toThrow();
});
