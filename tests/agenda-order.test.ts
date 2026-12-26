import { describe, expect, it } from "vitest";
import {
  agendaRequest,
  fields,
  selectOrder,
  projectOrder,
  parameters,
  returnOrder,
} from "../app/lib/agenda-order";
import { todayReturn, calendarReturn } from "../app/lib/appointment-detail";
import { agendaQuery } from "../app/lib/today-agenda";
import { calendarQuery } from "../app/lib/operational-calendar";

const id = "11111111-1111-4111-8111-111111111111";
const day = "2026-12-26";
const boundary = "1".repeat(64);
const asc = "sort=time&direction=asc";
describe("all-result agenda ordering", () => {
  it.each(fields)("starts %s ascending, toggles and resets on column change", (field) => {
    const order = selectOrder(field === "time" ? "customer.desc" : "time.asc", field);
    expect(order).toBe(field + ".asc");
    expect(selectOrder(order, field)).toBe(field + ".desc");
    expect(selectOrder(selectOrder(order, field), field)).toBe(order);
    expect(returnOrder(new URLSearchParams(parameters(order)))).toBe(order);
  });
  it.each([
    "sort=time",
    "direction=asc",
    "sort=staff&direction=asc",
    "sort=service&direction=ASC",
    "sort=customer&direction=desc%0A",
    asc + "&sort=status",
    asc + "&direction=desc",
    asc + "&boundary=" + boundary,
    asc + "&id=" + id,
    asc + "&id=" + id + "&boundary=Sam",
    "boundary=" + boundary,
    asc + "&id=" + id + "&boundary=" + boundary + "&boundary=" + boundary,
  ])("rejects incomplete or unsafe negotiation %s", (query) => {
    expect(agendaRequest(new URLSearchParams(query), false)).toBeNull();
  });
  it("keeps Agenda ordering separate from legacy RPC arguments and from Day", () => {
    expect(agendaRequest(new URLSearchParams("span=1&" + asc), true)).toBeNull();
    for (const calendar of [true, false]) {
      const q = new URLSearchParams({ after: "100", id, day });
      if (calendar) {
        q.set("span", "7");
        q.set("scope", "0".repeat(32));
      }
      const parse = calendar ? calendarQuery : agendaQuery;
      const original = parse(q);
      expect(original).not.toBeNull();
      expect(agendaRequest(q, calendar)?.headers).toEqual({});
      const sorted = agendaRequest(
        new URLSearchParams(q + "&" + asc + "&boundary=" + boundary),
        calendar,
      )!;
      expect(parse(sorted.q)).toEqual(original);
      expect(sorted.headers).toEqual({ "X-Reserve-Order": "time.asc", "X-Reserve-Boundary": boundary });
    }
  });
  it("fails closed on malformed page metadata and exposes no boundary on the last page", () => {
    const full = { more: true, items: Array(25).fill({}), order: "customer.desc", boundary };
    expect(projectOrder(full)).toEqual({ order: full.order, boundary });
    for (const patch of [
      { order: "unknown" },
      { items: [] },
      { boundary: "name" },
      { boundary: null },
    ]) {
      expect(() => projectOrder({ ...full, ...patch })).toThrow();
    }
    expect(projectOrder({ ...full, more: false })).toEqual({ order: full.order });
    expect(projectOrder({ more: false, items: [] })).toEqual({});
  });
  it("restores only allowlisted detail context and never restores a continuation or name", () => {
    const q = new URLSearchParams({
      view: "Agenda",
      day,
      section: "attention",
      sort: "practitioner",
      direction: "desc",
      location: id,
      customer: "Hidden",
      boundary,
    });
    expect(calendarReturn(q)).toEqual({ view: "Agenda", day, sort: "practitioner", direction: "desc" });
    expect(todayReturn(q)).toBe("sort=practitioner&direction=desc&section=attention&location=" + id);
    q.set("view", "Week");
    expect(calendarReturn(q)).toEqual({ view: "Week", day });
    q.set("sort", "Hidden");
    expect(todayReturn(q)).toBe("section=attention&location=" + id);
  });
});
