import { describe, expect, it } from "vitest";
import { childRequest, type SeriesPlan } from "../app/lib/appointment-series";

const assignment = {
  practitioner: "staff",
  service: "long",
  location: "room",
  start_ms: 1836401400000,
  review: "proof",
};
const step: SeriesPlan["items"][number] = {
  key: "original",
  appointment: null,
  day: "2028-03-13",
  conflict: null,
  decision: {
    ...assignment,
    minutes: 120,
    original_ms: 1836405000000,
    customer: "client",
    expected: 3,
    booking: "occurrence",
    reason: "BUSINESS_REQUEST",
  },
};

describe("Weekly operation transport", () => {
  it("has no executable child for conflicts or an unaccepted preview", () => {
    for (const change of [
      { key: null },
      { decision: null },
      { conflict: "unavailable_start" },
    ]) {
      expect(() => childRequest("create", { ...step, ...change })).toThrow(
        "unconfirmed",
      );
    }
  });
  it.each(["create","move","cancel"] as const)("refuses settled %s visits",kind=>{
    for(const status of [{stopped:true},{appointment:"recorded"}])
      expect(()=>childRequest(kind,{...step,...status})).toThrow("unconfirmed");
  });
  it("uses the same canonical booking key for commit and recovery without client duration", () => {
    expect(childRequest("create", step)).toEqual({
      path: "creation/commit",
      receipt: "creation/receipt",
      body: { customer: "client", ...assignment, request_key: "original" },
    });
  });
  it("moves one revision without passing customer details or cancellation fields", () => {
    expect(childRequest("move", step)).toEqual({
      path: "appointments/occurrence/reschedule",
      receipt: "appointments/occurrence/reschedule/receipt",
      body: { expected: 3, request_key: "original", move: assignment },
    });
  });
  it("uses the original cancellation receipt and never submits assignment fields", () => {
    expect(childRequest("cancel", step)).toEqual({
      path: "appointments/occurrence/cancel",
      receipt: "appointments/occurrence/cancel/receipt",
      body: {
        expected: 3,
        request_key: "original",
        reason: "BUSINESS_REQUEST",
      },
    });
  });
});
