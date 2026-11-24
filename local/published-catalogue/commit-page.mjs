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
export function confirmPage(r) {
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
    ["Date and time", time],
    ["Time zone", r.terms.zone],
    ["Booked terms", terms(r.terms, r.locale)],
  ];
  return shell(
    "Appointment booked",
    `<section class="identity"><h1>${esc(r.business)}</h1></section><section class="panel"><h2>Appointment booked</h2><dl>${rows.map(([k, v]) => `<div class="picked"><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl><p>Keep your booking reference. This local preview does not send notifications.</p></section>`,
  );
}
export function recoveryPage(slug) {
  return shell(
    "Check booking status",
    `<section class="panel"><h1>Check booking status</h1><p>Confirmation is unavailable. Check this submission again before starting another booking.</p><a href="/proposal/${esc(slug)}">Check this booking</a></section>`,
  );
}
