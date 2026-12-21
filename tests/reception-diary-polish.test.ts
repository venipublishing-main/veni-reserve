import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ReceptionExperience } from "../app/features/booking/reception-experience";
import { agendaRows, selectColumn, type AgendaSort, type ReceptionAppointment } from "../app/features/booking/agenda";
import { emptyConfiguration } from "../app/features/playground/session";
import { staffTheme } from "../app/features/playground/personnel";
import { conflictLines, spanLabelFrame } from "../app/features/playground/span-label";

const date = "2026-12-21";
const people = { a: "Amina", z: "Zola" };
const services = { s: "Studio session", c: "Consultation" };
const visit = (id: string, startMinute: number, staffId: string, serviceId: string): ReceptionAppointment => ({
  id, date, staffId, serviceId, startMinute, customerLabel: "Synthetic visitor " + id,
  status: "scheduled", durationMinutes: serviceId === "s" ? 120 : 30, bufferAfterMinutes: 10,
});
const visits = Object.freeze([visit("1", 780, "z", "s"), visit("2", 540, "z", "c"),
  visit("3", 780, "a", "c"), visit("4", 600, "a", "s")]);
const sort: AgendaSort = { column: "time", direction: "ascending" };
describe("reception agenda", () => {
  it.each([
    ["time", "2431", "3142"], ["service", "2341", "4123"], ["practitioner", "4321", "2143"],
    ["visitor", "1234", "4321"], ["status", "2431", "2431"],
  ] as const)("orders %s without reversing equal keys or mutating visits", (column, ascending, descending) => {
    const first = column === "time" ? sort : selectColumn(sort, column);
    const ids = (s: AgendaSort) => agendaRows(visits, people, services, s).map(r => r.appointment.id).join("");
    expect(ids(first)).toBe(ascending);
    expect(ids(selectColumn(first, column))).toBe(descending);
    expect(visits.map(a => a.id)).toEqual(["1", "2", "3", "4"]);
  });
  it("sorts displayed snapshot and fallback names, natural visitor numbers and mixed statuses", () => {
    const rows: ReceptionAppointment[] = [visits[1], { ...visits[0], id: "10", customerLabel: "synthetic VISITOR 10",
      staffName: "Ada", serviceName: "appointment", status: "checked_in" }];
    const ids = (column: AgendaSort["column"], direction: AgendaSort["direction"] = "ascending") =>
      agendaRows(rows, people, services, { column, direction }).map(r => r.appointment.id);
    expect(ids("visitor")).toEqual(["2", "10"]);
    expect(ids("visitor", "descending")).toEqual(["10", "2"]);
    for (const key of ["practitioner", "service", "status"] as const) {
      expect(ids(key)).toEqual(["10", "2"]);
      expect(ids(key, "descending")).toEqual(["2", "10"]);
    }
    expect(agendaRows([visits[1]], {}, {}, sort)[0]).toMatchObject({ practitioner: "z", service: "c" });
  });
  it("breaks identical time and display names by stable ID in both directions", () => {
    const same = [visit("b", 720, "z", "c"), visit("a", 720, "a", "c")];
    for (const s of [sort, selectColumn(sort, "time")]) {
      expect(agendaRows(same, { z: "Lee", a: "lee" }, services, s).map(r => r.appointment.id)).toEqual(["a", "b"]);
    }
  });
  it("gives only Time an initial aria-sort and keeps the standalone demo independent", () => {
    const html = renderToStaticMarkup(createElement(ReceptionExperience, { today: date, embedded: true }));
    expect(html.match(/aria-sort="ascending"/g)).toHaveLength(1);
    expect(html.split("<thead>")[1].split("</thead>")[0].match(/<button /g)).toHaveLength(5);
    expect(html).not.toContain("practitioner-dot");
  });
});

it("uses current ID colour, then snapshot, then deterministic palette, including pale and identical choices", () => {
  const c = emptyConfiguration();
  c.people = [{ id: "a", roles: [], name: "Same", colour: "#ffffff" }, { id: "b", roles: [], name: "Same", colour: "#ffffff" }];
  const theme = (id: string, snapshot?: string) => staffTheme(c, id, snapshot) as Record<string, string>;
  expect(theme("a", "#010203")).toEqual(theme("b"));
  expect(theme("b")["--staff-edge"]).not.toBe("#ffffff");
  c.people[0].colour = "#123456";
  expect(theme("a", "#aaaaaa")["--staff-colour"]).toBe("#123456");
  expect(theme("b")["--staff-colour"]).toBe("#ffffff");
  c.people[0].colour = "invalid";
  expect(theme("a", "#010203")["--staff-colour"]).toBe("#010203");
  expect(theme("missing", "#fedcba")["--staff-colour"]).toBe("#fedcba");
  expect(theme("missing", "url(x)")).toEqual(theme("missing"));
});

describe("visible timetable label budget", () => {
  const frame = (height: number, width = 120, x = 0, y = 0) =>
    spanLabelFrame({ x, y, width, height, border: 1 }, { width: 300, height: 200 });
  it("reveals service, visitor, practitioner and duration progressively and reversibly", () => {
    expect([12, 16, 32, 60, 90, 130, 180, 32].map(h => frame(h)?.fields)).toEqual([undefined, 1, 2, 3, 4, 5, 6, 2]);
  });
  it("keeps both split warnings complete and uses the legend marker in clipped lanes", () => {
    const conflict = (width: number, height: number, x = 0) =>
      spanLabelFrame({ x, y: 0, width, height, border: 3 }, { width: 300, height: 200 }, true)!;
    const lines = (f: ReturnType<typeof conflict>, status = "Busy") => conflictLines(f, "13:15", "13:15–14:15", status);
    expect(lines(conflict(60, 60))).toEqual(["13:15", "Conflict", "Busy"]);
    expect(lines(conflict(60, 120), "Booked")).toEqual(["13:15", "Conflict", "Booked"]);
    expect(lines(conflict(60, 38))).toEqual(["! 13:15", "Busy"]);
    expect(conflict(60, 60, -30).fields).toBe(1);
    expect(lines(conflict(60, 60, -30))).toEqual(["!"]);
    expect(lines(conflict(60, 60, 280))).toEqual(["!"]);
    expect(lines(conflict(120, 60))).toEqual(["13:15–14:15", "Conflict", "Busy"]);
  });
  it("clips on all edges and limits split lanes independently of appointment duration", () => {
    expect(frame(180, 60)).toMatchObject({ fields: 3, fullTime: false });
    expect(frame(180, 120, -80, -145)).toMatchObject({ fields: 2, style: { top: 144, left: 79, width: 39, height: 34 } });
    expect(frame(180, 120, 245, 165)).toMatchObject({ fields: 2, style: { width: 54, height: 34 } });
    expect(frame(180, 120, 300)).toBeNull();
    expect(frame(180, 120, 0, -180)).toBeNull();
  });
});
