import { describe, expect, it } from "vitest";
import {
  projectDetail,
  calendarReturn,
  historyQuery,
  detailPath,
} from "../app/lib/appointment-detail";
import { workspaceRoute } from "../app/lib/workspace-context";

const core = {
  reference: "DEMO-12345",
  revision: 3,
  timezone: "Africa/Johannesburg",
  service: "Consultation",
  practitioner: "Alex",
  location: "Oak Room",
  start: 0,
  end: 1800000,
  duration: 30,
  before: 5,
  after: 10,
  status: "SCHEDULED",
  confirmation: "PENDING",
  source: "PUBLIC_BOOKING",
};
const event = {
  revision: 1,
  time: "2026-11-25T12:00:00Z",
  actions: ["created"],
  status: "SCHEDULED",
  confirmation: "PENDING",
};
describe("Appointment detail projection", () => {
  it("projects only allowed fields from both layers of the document", () => {
    expect(
      projectDetail({
        ...core,
        history: [{ ...event, new_snapshot: {}, actor_user_id: "private" }],
        more: false,
        customer_id: "private",
        price_minor_units: 200,
      }),
    ).toEqual({ ...core, history: [event], more: false });
    expect(projectDetail(core)).toEqual(core);
  });
  it.each([
    { end: 5 },
    { timezone: "Unavailable/Zone" },
    { status: "OTHER" },
    { confirmation: "__proto__" },
    { revision: 0 },
    { source: "constructor" },
    { more: true, history: [] },
  ])("rejects malformed detail %o", (patch) => {
    expect(() => projectDetail({ ...core, ...patch })).toThrow();
  });
  it.each([
    [event, event],
    [{ ...event, revision: 4 }],
    [{ ...event, actions: ["note"] }],
    [{ ...event, time: "invalid" }],
  ])("fails closed on malformed history", (...events) => {
    expect(() =>
      projectDetail({ ...core, history: events, more: false }),
    ).toThrow();
  });
  it("binds history pagination to a positive bounded revision pair", () => {
    expect(historyQuery(new URLSearchParams())).toEqual({
      after_revision: null,
      expected_revision: null,
    });
    expect(historyQuery(new URLSearchParams("after=10&revision=11"))).toEqual({
      after_revision: 10,
      expected_revision: 11,
    });
    for (const text of [
      "after=1",
      "revision=2",
      "after=2&revision=1",
      "after=1&after=1&revision=2",
      "after=1&revision=2147483648",
      "customer=1",
    ])
      expect(historyQuery(new URLSearchParams(text))).toBeNull();
  });
  it("retains only supported calendar view and a real local date", () => {
    expect(
      calendarReturn(
        new URLSearchParams("view=Week&day=2028-02-29&name=secret"),
      ),
    ).toEqual({ view: "Week", day: "2028-02-29" });
    expect(
      calendarReturn(new URLSearchParams("view=/outside&day=2026-02-29")),
    ).toEqual({ view: "Day", day: "" });
  });
  it("resolves a two-ID workspace destination", () => {
    const tenant = "b93dd319-51bd-4d54-9908-b96eb50b3846",
      id = "302e59f3-be6b-43c0-a717-80d738980cb5";
    const path = detailPath(tenant, id, "from=today").split("?")[0];
    expect(workspaceRoute(path)).toEqual({
      target: tenant,
      page: "detail",
      appointment: id,
    });
    expect(workspaceRoute(path + "/extra")).toBeNull();
    expect(workspaceRoute(path.replace(id, "invalid"))).toBeNull();
  });
});
