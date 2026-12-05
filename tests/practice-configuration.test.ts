import { describe, expect, it, vi } from "vitest";
import { practiceConfiguration } from "../app/lib/practice-configuration.server";
import { parseWorkingDay } from "../app/features/site/practice-configuration";

describe("manager schedule editor", () => {
  it("represents a closed day, split shift and end-of-day boundary", () => {
    expect(parseWorkingDay(" ")).toEqual([]);
    expect(parseWorkingDay("08:15-12:00, 13:30-24:00")).toEqual([
      { opens: 495, closes: 720 },
      { opens: 810, closes: 1440 },
    ]);
  });
  it.each([
    "08:00-08:00",
    "08:00-12:00,12:00-15:00",
    "20:00-02:00",
    "12:30-14:00,13:59-16:00",
    "13:77-15:00",
  ])("rejects invalid periods %s", (input) => {
    expect(() => parseWorkingDay(input)).toThrow();
  });
});
describe("authenticated practice Worker dispatch", () => {
  const send = (body: object, method = "POST") =>
    new Request("https://reserve.invalid/practice/week", {
      method,
      body: JSON.stringify(body),
    });
  it("uses the selected tenant and rejects a body-supplied target", async () => {
    const rpc = vi.fn(async () => Response.json({ revision: 2 }));
    expect(
      (
        await practiceConfiguration(
          send({ practitioner: "person", target: "other" }),
          "selected",
          "week",
          rpc,
        )
      ).status,
    ).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
    expect(
      (
        await practiceConfiguration(
          send({ practitioner: "person" }),
          "selected",
          "week",
          rpc,
        )
      ).status,
    ).toBe(200);
    expect(rpc).toHaveBeenCalledWith("read_practitioner_schedule", {
      target: "selected",
      practitioner: "person",
    });
  });
  it("requires invitation acceptance to use the recipient entry point", async () => {
    const rpc = vi.fn(async () => Response.json({}));
    const body = {
      action: "accept",
      member: null,
      email: null,
      role_code: null,
      code: "code",
      request_key: null,
    };
    expect(
      (await practiceConfiguration(send(body), "selected", "team", rpc)).status,
    ).toBe(422);
    expect(rpc).not.toHaveBeenCalled();
  });
  it.each([
    [403, 403],
    [409, 409],
    [503, 503],
  ])("preserves a failed operation (%i)", async (status, expected) => {
    const response = await practiceConfiguration(
      send({}),
      "selected",
      "grace",
      async () => new Response(null, { status }),
    );
    expect(response.status).toBe(expected);
    expect(await response.json()).toEqual(
      expect.objectContaining({ error: expect.any(String) }),
    );
  });
});
