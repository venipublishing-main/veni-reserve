import { describe, expect, it, vi } from "vitest";
import {
  validPayload,
  validResult,
  signed,
} from "../app/lib/reception-requests";
import { workspaceRequests } from "../app/lib/reception-requests.server";

const id = "60eed594-54ae-4736-8a23-150c0c36f740",
  key = "086be7a3-047a-4411-9ead-cb741c284872";
const input = {
    request_id: id,
    expected: 1,
    decision: "ACCEPTED",
    reason: null,
    operation: key,
  },
  command = { ...input, review: "c".repeat(64) };
const page = { filter_state: "PENDING", before_id: null, before_time: null },
  stamp = "2026-12-04T09:00:00Z";
const row = {
  id,
  submitted: stamp,
  expires: stamp,
  start_ms: 1800000000000,
  state: "PENDING",
  revision: 1,
  participant: "Sam",
  service: "Lesson",
  practitioner: "Mara",
  location: "Studio",
  zone: "Africa/Johannesburg",
};
const post = (body: unknown) =>
  new Request("https://example.test/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
describe("reception workspace boundary", () => {
  it("requires the original revision, bounded decision and operation", () => {
    expect(validPayload("review", input)).toBe(true);
    expect(signed(command)).toBe(true);
    for (const extra of [
      { reason: "other" },
      { expected: 2 },
      { operation: "wrong" },
      { start_ms: 5 },
      { decision: "PENDING" },
      { review: "new proof" },
    ])
      expect(validPayload("review", { ...input, ...extra })).toBe(false);
  });
  it("accepts only the four operational decline categories", () => {
    for (const reason of [
      "unavailable_time",
      "cannot_accommodate",
      "duplicate",
      "other",
    ])
      expect(
        validPayload("review", { ...input, decision: "DECLINED", reason }),
      ).toBe(true);
    expect(
      validPayload("review", {
        ...input,
        decision: "DECLINED",
        reason: "private note",
      }),
    ).toBe(false);
  });
  it("requires both parts of a keyset cursor and limits the queue to 25 minimal rows", () => {
    expect(validPayload("queue", { ...page, before_id: id })).toBe(false);
    expect(
      validPayload("queue", { ...page, before_id: id, before_time: stamp }),
    ).toBe(true);
    const valid = (rows: unknown[]) =>
      validResult("queue", { items: rows, more: false }, page);
    expect(valid([row])).toBe(true);
    for (const bad of [
      { ...row, verified_email: "private" },
      { ...row, revision: 2 },
      { ...row, state: "EXPIRED" },
      { ...row, zone: null },
    ])
      expect(valid([bad])).toBe(false);
    expect(valid(Array(26).fill(row))).toBe(false);
  });
  it("accepts a fixed-price reviewed assignment and rejects surplus upstream evidence", () => {
    const assignment = {
      staff_id: id,
      service_id: id,
      location_id: id,
      start_ms: 1800000000000,
      service_name: "Lesson",
      staff_name: "Mara",
      location_name: "Studio",
      practitioner_timezone: "UTC",
      location_timezone: "UTC",
      price_minor_units: 45000,
      currency: "ZAR",
      duration_minutes: 60,
      buffer_before_minutes: 0,
      buffer_after_minutes: 0,
      notice_minutes: 0,
      horizon_days: 90,
      grid_minutes: 20,
    };
    const terms = {
      minutes: 60,
      zone: "UTC",
      price: { display: "AMOUNT", minor: 45000, currency: "ZAR" },
    };
    const review = {
      id,
      revision: 1,
      operation: key,
      decision: "ACCEPTED",
      reason: null,
      review: command.review,
      assignment,
      terms,
      expires: stamp,
    };
    expect(validResult("review", review, input)).toBe(true);
    for (const extra of [
      { secret: "private" },
      { assignment: { ...assignment, contact: "private" } },
      { terms: { ...terms, internal: true } },
    ])
      expect(validResult("review", { ...review, ...extra }, input)).toBe(false);
  });
  it("keeps read-only recovery distinct from commitment", async () => {
    const upstream = vi.fn(async () => Response.json({ recorded: false }));
    const r = await workspaceRequests(post(command), id, "receipt", upstream);
    expect(r.status).toBe(200);
    expect(r.headers.get("Cache-Control")).toContain("no-store");
    expect(upstream.mock.calls[0]).toEqual([
      "request_decision",
      { ...command, target: id, action: "receipt" },
      expect.any(Number),
    ]);
    expect(
      (await workspaceRequests(post(command), id, "commit", upstream)).status,
    ).toBe(503);
  });
  it("retries serialization errors with the same signed decision", async () => {
    const upstream = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "40001" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ recorded: false }));
    expect(
      (await workspaceRequests(post(command), id, "receipt", upstream)).status,
    ).toBe(200);
    expect(upstream.mock.calls[0][1]).toEqual(upstream.mock.calls[1][1]);
    expect(upstream.mock.calls[1][2]).toBeLessThanOrEqual(5000);
  });
  it("rejects oversized, unreviewed and surplus inputs before transport", async () => {
    const upstream = vi.fn();
    for (const body of [
      input,
      { ...command, email: "private" },
      { ...command, review: "a".repeat(3000) },
    ])
      expect(
        (await workspaceRequests(post(body), id, "commit", upstream)).status,
      ).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });
  it("retains definitive permission and conflict outcomes", async () => {
    for (const [code, status] of [
      ["PT409", 409],
      ["PT403", 403],
    ] as const) {
      const upstream = vi.fn(async () =>
        Response.json({ code, message: "stale_revision" }, { status }),
      );
      expect(
        (await workspaceRequests(post(command), id, "commit", upstream)).status,
      ).toBe(status);
      expect(upstream).toHaveBeenCalledTimes(1);
    }
  });
});
