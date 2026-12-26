import { describe, it, expect } from "vitest";
import {
  agendaQuery,
  projectAgenda,
  type Agenda,
} from "../app/lib/today-agenda";
import {
  accessStatus,
  type WorkspaceTenant,
} from "../app/lib/workspace-context";

const id = "11111111-1111-4111-8111-111111111111";
const item = {
  id,
  revision: 2,
  start: Date.UTC(2026, 2, 8),
  end: Date.UTC(2026, 2, 8, 1),
  service: "Consultation",
  location: "Studio",
  locationId: id,
  staff: "Practitioner",
  status: "CHECKED_IN" as const,
  confirmation: "PENDING" as const,
};
const page: Agenda = {
  day: "2026-03-08",
  timezone: "UTC",
  first: item.start,
  until: item.start + 86400000,
  items: [item],
  more: false,
};
describe("Today HTTP contract", () => {
  it("projects a display token without a Staff identifier or unsafe CSS", () => {
    const project = (staffColour: unknown) =>
      projectAgenda({...page,items:[{...item,staffId:id,staffColour}]}).items[0];
    expect(project("#BE123C")).toEqual({...item,staffColour:"#BE123C"});
    expect(project("url(example.invalid)")).toEqual(item);
    expect(project(null)).toEqual(item);
  });
  it.each([
    "day=2026-02-30",
    "day=bad",
    "section=all",
    "staff=" + id,
    "location=1",
    "after=1",
    "id=" + id,
    "day=2026-03-08&after=Infinity&id=" + id,
    "section=agenda&section=attention",
    "limit=1000",
  ])("rejects unsupported query %s", (query) => {
    expect(agendaQuery(new URLSearchParams(query))).toBeNull();
  });
  it("binds the next page to a date and both chronological keys", () => {
    expect(
      agendaQuery(
        new URLSearchParams({
          day: page.day,
          location: id,
          id,
          after: String(item.start),
          section: "attention",
        }),
      ),
    ).toEqual({
      local_day: page.day,
      location: id,
      after_id: id,
      after_start: item.start,
      section: "attention",
    });
  });
  it("projects operational fields and omits extra identity and customer fields", () => {
    expect(
      projectAgenda({
        ...page,
        items: [
          {
            ...item,
            email: "synthetic@example.invalid",
            notes: "private",
          } as typeof item,
        ],
      }),
    ).toEqual(page);
    expect(
      projectAgenda({ ...page, items: [{ ...item, customer: "Robin" }] })
        .items[0].customer,
    ).toBe("Robin");
  });
  it.each([
    { items: Array(26).fill(item) },
    { items: [{ ...item, end: item.start }] },
    { timezone: "Mars/Olympus" },
    { items: [{ ...item, confirmation: "UNKNOWN" }] },
  ])("rejects an invalid dependency response", (patch) => {
    expect(() => projectAgenda({ ...page, ...patch } as Agenda)).toThrow();
  });
  it("allows both appointment scopes independently of customer or staff management", () => {
    for (const cap of ["appointments.read_all", "appointments.read_own"])
      expect(
        accessStatus(
          { capabilities: ["tenant.read", cap] } as WorkspaceTenant,
          "today",
        ),
      ).toBe(200);
    expect(
      accessStatus(
        {
          capabilities: ["tenant.read", "customers.read_all"],
        } as WorkspaceTenant,
        "today",
      ),
    ).toBe(403);
  });
});
