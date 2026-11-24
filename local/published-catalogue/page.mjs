import { URLSearchParams } from "node:url";
const esc = (v) =>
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
const shell = (
  title,
  content,
) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Reserve</title><link rel="stylesheet" href="/catalogue.css"><script src="/catalogue-history.js" defer></script></head><body>
<header><span class="mast">Veni Reserve</span><span>Local booking preview</span></header><main>${content}</main></body></html>`;
export const unavailable = () =>
  shell(
    "Page unavailable",
    '<section class="empty"><h1>Booking page unavailable</h1><p>This business or selection is unavailable.</p></section>',
  );
function terms(service, locale) {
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
export function page(dto, slug) {
  const { business, selection, version } = dto,
    root = "/catalogue/" + slug;
  const service = dto.services.find((s) => s.id === selection.service),
    location = dto.locations?.find((l) => l.id === selection.location);
  const staff = dto.staff?.find((p) => p.id === selection.staff);
  const title = selection.mode
    ? "Your selection"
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
    choices =
      '<p class="notice">Date and time selection and booking submission are not yet enabled.</p>';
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
  const back = selection.mode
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
