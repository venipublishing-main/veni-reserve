import { createHmac } from "node:crypto";
import { esc, shell, terms } from "./page.mjs";
export const submissionNonce = (secret) =>
  createHmac("sha256", secret)
    .update("submit-reviewed-booking-v1")
    .digest("hex");
export const recoveryCookie = (slug, key, secret) =>
  `reserve_recovery=${key}.${secret}; Path=/proposal/${slug}; HttpOnly; SameSite=Strict; Max-Age=86400`;
export function recoveryCredential(header = "") {
  const raw = header
    .split(/;\s*/)
    .find((c) => c.startsWith("reserve_recovery="));
  const m =
    /^reserve_recovery=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([0-9a-f]{64})$/.exec(
      raw ?? "",
    );
  return m ? { key: m[1], secret: m[2] } : null;
}
// Distinct purposes keep the visible form nonce separate from the HttpOnly permit.
export function repeatToken(secret, slug, purpose) {
  return createHmac("sha256", secret)
    .update("repeat-booking-v1/" + slug + "/" + purpose)
    .digest("hex");
}
function againForm(slug, credential) {
  return `<form method="post" action="/proposal/${esc(slug)}"><input type="hidden" name="action" value="again"><input type="hidden" name="nonce" value="${repeatToken(credential.secret, slug, "form")}"><button>Book another appointment</button></form>`;
}
export function expiredPage(slug, credential) {
  return shell(
    "Proposal expired",
    `<section class="panel proposal"><h1>Proposal expired</h1><p>This draft expired before a booking was completed. Start again to choose a current time.</p>${againForm(slug, credential)}</section>`,
  );
}
export function confirmPage(r, slug, credential, unavailable = false) {
  if (r.state) {
    const withdraw =
      r.state === "PENDING" && credential
        ? `<form method="post" action="/proposal/${esc(slug)}"><input type="hidden" name="nonce" value="${repeatToken(credential.secret, slug, "withdraw:1")}"><input type="hidden" name="revision" value="1"><label><input type="checkbox" required name="confirmed" value="yes">I want to withdraw this request</label><button name="action" value="withdraw">Withdraw booking request</button></form>`
        : "";
    const outcome = r.state==="ACCEPTED" ? "Appointment confirmed · "+esc(r.appointment_reference)
      : r.state==="PENDING" ? "The requested time is not reserved."
      : "This request is closed. No appointment was created from it.";
    return shell(
      "Booking request",
      `<section class="panel proposal request-receipt"><h1>Booking request</h1><p>Request reference ${esc(r.reference)}</p><p>Status: ${esc(r.state)}</p><p>${outcome} Contact the practice if you need assistance.</p>${withdraw}</section>`,
    );
  }
  const time = new Intl.DateTimeFormat(r.locale, {
    timeZone: r.terms.zone,
    dateStyle: "full",
    timeStyle: "long",
  }).format(r.start);
  const rows = [
    ["Booking reference", r.reference],
    ["Business", r.business],
    ["Service", r.service],
    ["Location", r.location],
    ["Team member", r.staff],
    ["Originally booked for", time],
    ["Time zone", r.terms.zone],
    ["Booked terms", terms(r.terms, r.locale)],
  ];
  return shell(
    "Appointment booked",
    `<section class="identity"><h1>${esc(r.business)}</h1></section><section class="panel proposal"><h2>Appointment booked</h2><p>This is your original booking confirmation. Contact the business for the current appointment details or status.</p><dl>${rows.map(([k, v]) => `<div class="picked"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl><p>Keep your reference. This local preview does not send notifications.</p>${unavailable ? "<p>New bookings are currently unavailable for this business.</p>" : credential ? againForm(slug, credential) : ""}</section>`,
  );
}
export function recoveryPage(slug) {
  return shell(
    "Check booking status",
    `<section class="panel"><h1>Check booking status</h1><p>We cannot confirm the outcome here. Check again before starting another booking. If this browser can no longer recover the confirmation, contact the business.</p><a href="/proposal/${esc(slug)}">Check this booking</a></section>`,
  );
}

export function retryPage(slug, credential) {
  return shell(
    "Recover reviewed submission",
    `<section class="panel"><h1>Recover reviewed submission</h1><p>No committed result was found. You can retry the original reviewed submission.</p><form method="post" action="/proposal/${esc(slug)}"><input type="hidden" name="nonce" value="${submissionNonce(credential.secret)}"><button name="action" value="book">Retry reviewed submission</button></form></section>`,
  );
}
