import { submissionNonce } from "./commit-page.mjs";
import { esc, shell, terms } from "./page.mjs";
import { field } from "./form-contract.mjs";
const captions = {
  booking_terms: "Booking terms",
  cancellation: "Cancellation and rescheduling",
  privacy_notice: "Privacy notice acknowledgement",
  service_acknowledgement: "Service acknowledgement",
  required_consent: "Required consent",
  marketing: "Optional marketing permission",
};
const input = (
  key,
  label,
  value = "",
  type = "text",
  required = true,
  max = 80,
) =>
  `<label>${esc(label)}<input name="${key}" type="${type}" value="${esc(value)}" maxlength="${max}" ${required ? "required" : ""}></label>`;
const option = (v, label, stored) =>
  `<option value="${esc(v)}" ${stored === v ? "selected" : ""}>${esc(label)}</option>`;
function people(form, p) {
  return `<p>Use fictional details for this local preview.</p>${form.onBehalf ? `<label>Who is the booking for?<select name="mode">${option("self", "Myself", p.mode)}${option("other", "Another person", p.mode)}</select></label>` : '<input type="hidden" name="mode" value="self">'}
  <fieldset><legend>Person arranging the booking</legend>${input("first", "First name", p.first)}${input("last", "Surname", p.last)}
  ${form.contact === "email" ? input("email", "Booking email", p.email, "email", true, 254) : input("telephone", "Booking telephone (international)", p.telephone, "tel", true, 32)}</fieldset>
  ${
    form.onBehalf
      ? `<details ${p.mode === "other" ? "open" : ""}><summary>Participant details for bookings on behalf of another person</summary>
  ${input("participantFirst", "Participant first name", p.participantFirst, "text", false)}${input("participantLast", "Participant surname", p.participantLast, "text", false)}
  <label>Claimed relationship<select name="relationship">${option("", "Select if applicable", p.relationship)}${["parent", "guardian", "carer", "assistant", "other"].map((v) => option(v, v, p.relationship)).join("")}</select></label>
  <p>This claim applies to this proposal only. It grants no access to another person’s information.</p></details>`
      : ""
  }`;
}
function control(i, value) {
  const key = field(i),
    req = i.required ? "required" : "",
    r = i.rules;
  const legend = esc(i.wording) + (i.required ? " (required)" : " (optional)");
  if (i.family === "policy" || ["acknowledgement", "yes_no"].includes(i.kind)) {
    return `<fieldset><legend>${esc(captions[i.kind] ?? "Question")}</legend><p>${legend}</p>${[
      ["yes", i.family === "policy" ? "Accept" : "Yes"],
      ["no", i.family === "policy" ? "Decline" : "No"],
    ]
      .map(
        ([v, label]) =>
          `<label><input type="radio" name="${key}" value="${v}" ${value === (v === "yes") ? "checked" : ""} ${req}>${label}</label>`,
      )
      .join("")}</fieldset>`;
  }
  if (i.kind.endsWith("_choice"))
    return `<fieldset><legend>${legend}</legend>${r.options.map((o) => `<label><input type="${i.kind === "single_choice" ? "radio" : "checkbox"}" name="${key}" value="${esc(o.id)}" ${(Array.isArray(value) ? value.includes(o.id) : value === o.id) ? "checked" : ""} ${i.kind === "single_choice" ? req : ""}>${esc(o.label)}</label>`).join("")}</fieldset>`;
  if (i.kind === "long_text")
    return `<label>${legend}<textarea name="${key}" maxlength="${r.maxLength ?? 1200}" ${req}>${esc(value ?? "")}</textarea></label>`;
  return `<label>${legend}<input name="${key}" type="${i.kind === "short_text" ? "text" : i.kind}" value="${esc(value ?? "")}" ${req} maxlength="${r.maxLength ?? 160}" ${i.kind === "number" ? 'step="any"' : ""} ${r.min === undefined ? "" : 'min="' + esc(r.min) + '"'} ${r.max === undefined ? "" : 'max="' + esc(r.max) + '"'}></label>`;
}
function display(i, v) {
  if (v === undefined) return "No choice supplied";
  if (typeof v === "boolean")
    return i.family === "policy"
      ? v
        ? "Accepted"
        : "Declined"
      : v
        ? "Yes"
        : "No";
  if (i.rules.options)
    return i.rules.options
      .filter((o) => (Array.isArray(v) ? v : [v]).includes(o.id))
      .map((o) => o.label)
      .join(", ");
  return v;
}
export function proposalPage(d, dto, form, availability) {
  const { q, date, start } = d.selected,
    p = d.people ?? {};
  const service = dto.services.find((s) => s.id === q.service),
    location = dto.locations.find((s) => s.id === q.location);
  const title = {
    details: "Customer details",
    verify: "Verify your booking email",
    questions: "Questions and acknowledgements",
    review: "Review your booking information",
  }[d.step];
  const token = `<input type="hidden" name="nonce" value="${d.nonce}">`;
  const wrap = (contents) =>
    `<form method="post" action="/proposal/${esc(q.slug)}" autocomplete="off">${token}${contents}</form>`;
  const button = (action, label) =>
    `<button name="action" value="${action}">${label}</button>`;
  const rows = (pairs) =>
    `<dl>${pairs.map(([k, v]) => `<div class="picked"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
  const when = new Intl.DateTimeFormat(dto.business.locale, {
    timeZone: location.timezone,
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  }).format(start);
  let body;
  if (d.step === "details")
    body = wrap(people(form, p) + button("details", "Continue to questions"));
  else if (d.step === "verify") {
    body =
      "<p>Verify access to your booking email before submitting. If verification is unavailable, contact the practice.</p>" +
      wrap(
        button(
          "sendCode",
          d.challenge ? "Send another code" : "Send verification code",
        ),
      ) +
      (d.challenge
        ? wrap(
            input("code", "Verification code", "", "text", true, 10) +
              button("verify", "Verify email"),
          )
        : "");
  } else if (d.step === "questions")
    body = wrap(
      form.items.map((i) => control(i, d.answers[field(i)])).join("") +
        button("questions", "Review booking information"),
    );
  else
    body = `<p class="notice">${d.guestKind === "APPROVAL_REQUIRED" ? "The requested time is provisional and requires practice approval." : "Your booking information is ready for review."} No Appointment has been made, and the selected time is not reserved.</p>
    ${rows([["Booker", p.first + " " + p.last], ["Primary participant", p.mode === "self" ? p.first + " " + p.last : p.participantFirst + " " + p.participantLast], ...(p.mode === "other" ? [["Claimed relationship", p.relationship]] : []), ["Booking contact", p[form.contact]], ...form.items.map((i) => [i.wording, display(i, d.answers[field(i)])])])}
    ${d.prepared ? `<form method="post" action="/proposal/${esc(q.slug)}" data-commit><input type="hidden" name="nonce" value="${submissionNonce(d.prepared.secret)}"><input type="hidden" name="action" value="book"><button>${d.guestKind === "APPROVAL_REQUIRED" ? "Submit booking request" : "Book appointment"}</button><span role="status"></span></form>` : `<button disabled>Booking unavailable in this preview</button>${d.commitLimit ? "<p>" + esc(d.commitLimit) + "</p>" : ""}`}`;
  return shell(
    title,
    `<section class="identity"><h1>${esc(dto.business.name)}</h1>${rows([
      ["Service", service.name],
      ["Location", location.name],
      [
        "Team member",
        dto.staff?.find((s) => s.id === q.staff)?.name ?? "No preference",
      ],
      ["Date and time", date + " · " + when],
      ["Time zone", location.timezone],
      ["Service terms", terms(service, dto.business.locale)],
    ])}</section>
    <section class="panel proposal"><h2>${title}</h2>${d.error ? `<div class="notice" role="alert" tabindex="-1" autofocus>${esc(d.error)}</div>` : ""}${body}
    <nav aria-label="Edit proposal">${d.step !== "details" ? wrap(button("editDetails", "Edit customer details")) : ""}${d.step === "review" ? wrap(button("editQuestions", "Edit questions and choices")) : ""}
    <a href="${esc(availability)}">Return to availability</a>${wrap(button("abandon", "Discard proposal"))}</nav></section>`,
  );
}
