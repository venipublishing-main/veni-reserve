import { dateString, localDate, selectionParams } from "./day-reader.mjs";
import { URLSearchParams } from "node:url";
export const esc = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const delivery = {
  PHYSICAL: "In person",
  VIRTUAL: "Online",
  MOBILE: "Mobile",
  OTHER: "Other",
};
export const shell = (
  title,
  content,
) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Reserve</title><link rel="stylesheet" href="/catalogue.css"><script src="/catalogue-history.js" defer></script></head><body>
<header><span class="mast">Veni Reserve</span><span>Local booking preview</span></header><main>${content}</main></body></html>`;
export const unavailable = (
  slug,
  message = "This business or selection is unavailable.",
) =>
  shell(
    "Page unavailable",
    '<section class="empty"><h1>Booking page unavailable</h1><p>' +
      esc(message) +
      "</p>" +
      (slug
        ? '<a href="/catalogue/' +
          esc(slug) +
          '">Return to service selection</a>'
        : "") +
      "</section>",
  );
export function terms(service, locale) {
  const list = [service.minutes ? `${service.minutes} min` : "Duration varies"];
  if (service.price) {
    if (service.price.display === "ON_REQUEST") list.push("Price on request");
    else {
      const f = new Intl.NumberFormat(locale, {
        style: "currency",
        currency: service.price.currency,
      });
      const unit = 10 ** f.resolvedOptions().maximumFractionDigits;
      list.push(
        (service.price.display === "FROM" ? "From " : "") +
          f.format(service.price.minor / unit),
      );
    }
  }
  return list.join(" · ");
}
function calendar(root, q, locale, zone, view) {
  const params = selectionParams(q);
  const date = view?.date ?? localDate(Date.now(), zone);
  function href(next, stamp) {
    const p = new URLSearchParams(params);
    p.set("date", next);
    if (stamp != null) p.set("start", String(stamp));
    return esc(root + "?" + p);
  }
  const hidden = Array.from(
    params,
    ([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`,
  ).join("");
  const form = `<form action="${root}" method="get">${hidden}<label for="booking-date">Date at this location</label><div class="date-field"><input id="booking-date" type="date" name="date" required min="2000-01-01" max="2100-12-31" value="${date}"><button>Show times</button></div></form>`;
  if (!view) return form;
  const dayTitle = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    dateStyle: "full",
  }).format(new Date(date + "T12:00Z"));
  function adjacent(offset, label) {
    const next = new Date(Date.parse(date + "T12:00Z") + offset * 86400000)
      .toISOString()
      .slice(0, 10);
    return dateString(next) ? `<a href="${href(next)}">${label}</a>` : "";
  }
  const nav = `<nav class="date-nav" aria-label="Change date">${adjacent(-1, "Previous day")}${adjacent(1, "Next day")}</nav><h3>${esc(dayTitle)}</h3>`;
  if (!view.day)
    return (
      form +
      nav +
      `<p class="notice">Times are unavailable. <a href="${href(date)}">Try this date again</a></p>`
    );
  const times = view.day.starts;
  const format = new Intl.DateTimeFormat(locale, {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "shortOffset",
  });
  const selected = times.includes(view.start);
  const message = selected
    ? `<p class="notice"><strong>${esc(format.format(view.start))}</strong><br>No Appointment has been made. The selected time is provisional.</p><a class="choice" href="${href(date, view.start).replace("/catalogue/", "/proposal/")}">Continue to customer details →</a>`
    : view.start !== null
      ? '<p class="notice">That time is no longer available. Choose another time.</p>'
      : "";
  return (
    form +
    nav +
    '<p class="notice recovery" id="time-unavailable">Your previous time is no longer available. Choose another time.</p>' +
    message +
    (times.length
      ? `<div class="time-grid" aria-label="Available times">${times.map((n) => `<a href="${href(date, n)}"${selected && view.start === n ? ' aria-current="true"' : ""}>${esc(format.format(n))}</a>`).join("")}</div>`
      : '<p class="notice">No times are available on this date. Try another day.</p>')
  );
}
export function page(dto, slug, view) {
  const { business, selection, version } = dto,
    root = "/catalogue/" + slug;
  const service = dto.services.find((s) => s.id === selection.service),
    location = dto.locations?.find((l) => l.id === selection.location);
  const staff = dto.staff?.find((p) => p.id === selection.staff);
  const title = selection.mode
    ? "Choose a date and time"
    : location
      ? "Choose " +
        (business.staffSingular
          ? "a " + business.staffSingular.toLowerCase()
          : "a team member")
      : service
        ? "Choose a location"
        : "Choose a service";
  function link(fields) {
    return esc(
      root + "?" + new URLSearchParams({ version, ...fields }).toString(),
    );
  }
  function card(href, name, detail, meta) {
    return `<a class="choice" href="${href}"><span><strong>${esc(name)}</strong>${detail ? `<span class="desc">${esc(detail)}</span>` : ""}${meta ? `<span class="terms">${esc(meta)}</span>` : ""}</span><span aria-hidden="true" class="arrow">→</span></a>`;
  }
  const picked = [
    [service, "Service", root],
    [
      location,
      "Location",
      dto.locations?.length > 1 ? link({ service: service.id }) : null,
    ],
    [
      selection.mode ? { name: staff?.name ?? "No preference" } : null,
      business.staffSingular ?? "Team member",
      location ? link({ service: service.id, location: location.id }) : root,
    ],
  ].filter(([v]) => v);
  const summary = picked
    .map(
      ([item, label, href]) =>
        `<div class="picked"><dt>${esc(label)}</dt><dd>${esc(item.name)}${href ? ` <a href="${href}" aria-label="Change ${esc(label.toLowerCase())}">Change</a>` : ""}</dd></div>`,
    )
    .join("");
  let choices;
  if (selection.mode)
    choices = calendar(
      root,
      { version, ...selection, automatic: selection.mode === "NO_PREFERENCE" },
      business.locale,
      location.timezone,
      view,
    );
  else if (location) {
    const common = { service: service.id, location: location.id };
    choices =
      (dto.noPreference
        ? card(
            link({ ...common, mode: "NO_PREFERENCE" }),
            "No preference",
            "Choose any eligible team member.",
            "",
          )
        : "") +
      dto.staff
        .map((p) => card(link({ ...common, staff: p.id }), p.name, p.bio, ""))
        .join("");
  } else if (service)
    choices = dto.locations
      .map((l) =>
        card(
          link({ service: service.id, location: l.id }),
          l.name,
          l.description,
          delivery[l.kind],
        ),
      )
      .join("");
  else
    choices = dto.services
      .map((s) =>
        card(
          link({ service: s.id }),
          s.name,
          s.description,
          [s.category, terms(s, business.locale)].filter(Boolean).join(" · "),
        ),
      )
      .join("");
  const back =
    view?.start != null
      ? link({
          ...Object.fromEntries(selectionParams(view.q)),
          date: view.date,
        })
      : selection.mode
        ? link({ service: service.id, location: location.id })
        : location && dto.locations.length > 1
          ? link({ service: service.id })
          : root;
  return shell(
    business.name,
    `<section class="identity"><div class="monogram" aria-hidden="true">${esc(
      business.name
        .split(/\s+/)
        .slice(0, 2)
        .map((w) => Array.from(w)[0])
        .join(""),
    )}</div><h1>${esc(business.name)}</h1><p class="zone">Time zone · ${esc(location?.timezone ?? business.timezone)}</p>${summary ? `<dl aria-label="Selected booking choices">${summary}</dl>` : ""}</section><section class="panel" aria-labelledby="step">${service ? `<a class="back" href="${back}">← Back</a>` : ""}<h2 id="step">${esc(title)}</h2>${choices || '<p class="notice">There are no choices available for this selection.</p>'}</section>`,
  );
}
