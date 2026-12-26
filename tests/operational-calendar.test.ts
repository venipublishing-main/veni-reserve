import { describe, expect, it } from "vitest";
import {
  calendarQuery,
  projectCalendar,
  shiftDay,
} from "../app/lib/operational-calendar";

const id = "11111111-1111-4111-8111-111111111111",
  scope = "e".repeat(32);
const first = Date.UTC(2026, 2, 8, 5),
  until = first + 23 * 3600000;
const row = {
  id,
  staffId: id,
  locationId: id,
  location: "Room",
  staff: "Alex",
  service: "Consultation",
  revision: 1,
  status: "SCHEDULED",
  confirmation: "PENDING",
  start: first,
  end: first + 1800000,
  notes: "private",
  email: "hidden@example.invalid",
};
const page = {
  day: "2026-03-08",
  timezone: "America/New_York",
  first,
  until,
  more: false,
  items: [row],
  scope,
  boundaries: [first, until],
};
describe("Calendar HTTP contract", () => {
  it("retains authorised identity and page order for identical labels", () => {
    const other = "22222222-2222-4222-8222-222222222222";
    const result = projectCalendar({...page, more:true, items:[
      {...row,staffColour:"#BE123C"},
      {...row,id:other,staffId:other,staffColour:"#0369A1"},
    ]},1);
    expect(result.more).toBe(true);
    expect(result.items.map(x=>[x.id,x.staffId,x.staff,x.staffColour])).toEqual([
      [id,id,"Alex","#BE123C"],[other,other,"Alex","#0369A1"],
    ]);
  });
  it.each([
    "span=30",
    "span=0",
    "span=1&span=7",
    "practitioner=wrong",
    "section=agenda",
    "day=2026-02-29",
    "after=1&id=" + id,
    "scope=" + scope,
    "limit=200",
  ])("rejects invalid query %s", (q) => {
    expect(calendarQuery(new URLSearchParams(q))).toBeNull();
  });
  it("pins pagination to dates and authority", () => {
    expect(
      calendarQuery(
        new URLSearchParams({
          span: "7",
          day: page.day,
          location: id,
          practitioner: id,
          scope,
          after: "1",
          id,
        }),
      ),
    ).toEqual({
      span: 7,
      local_day: page.day,
      location: id,
      practitioner: id,
      expected_scope: scope,
      after_start: 1,
      after_id: id,
    });
  });
  it("projects only the permitted appointment fields and filter identities", () => {
    const projected = projectCalendar(page, 1);
    expect(projected.items[0].staffId).toBe(id);
    for (const key of ["notes", "email", "customer"])
      expect(projected.items[0]).not.toHaveProperty(key);
  });
  it.each([
    { boundaries: [until, first] },
    { boundaries: [] },
    { scope: "bad" },
    { items: [{ ...row, staffId: null }] },
  ])("fails closed for invalid range or practitioner", (patch) => {
    expect(() => projectCalendar({ ...page, ...patch }, 1)).toThrow();
  });
  it("advances civil dates across leap days and year boundaries", () => {
    expect(shiftDay("2024-03-01", -1)).toBe("2024-02-29");
    expect(shiftDay("2026-12-28", 7)).toBe("2027-01-04");
  });
});
