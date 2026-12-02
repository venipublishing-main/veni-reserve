import { describe, expect, it, vi } from "vitest";
import {
  matrix,
  routeList,
  configuration,
  decision,
  reviewed,
  recorded,
} from "../app/lib/capture-policy";
import { workspaceCapturePolicy } from "../app/lib/capture-policy.server";

const target = "60eed594-54ae-4736-8a23-150c0c36f740";
const key = "086be7a3-047a-4411-9ead-cb741c284872";
const approved = ["booking_terms.telephone"];
const proof = "c".repeat(64);
const proposal = { expected: 0, request_key: key, routes: approved };
const cmd = { ...proposal, review: proof };
const review = { previous: [], proposed: approved, revision: 0, review: proof };
const receipt = {
  recorded: true,
  previous: [],
  approved,
  revision: 1,
  actor: target,
  membership: key,
  request_key: key,
  at: "2026-12-02T14:00:00Z",
};
const cfg = {
  routes: matrix,
  approved: [],
  revision: 0,
  history: [],
  actions: ["approve", "withdraw"],
};
const post = (v: unknown) =>
  new Request("https://reserve.example.test", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(v),
  });

describe("Tenant-managed assisted capture", () => {
  it("projects ten unique routes and an empty initial configuration", () => {
    expect(matrix).toHaveLength(10);
    expect(routeList(matrix)).toBe(true);
    expect(configuration(cfg)).toBe(true);
  });
  it.each([
    ["marketing.telephone"],
    ["booking_terms.web"],
    [...approved, ...approved],
  ])("rejects unsupported or repeated routes %j", (...routes) =>
    expect(routeList(routes)).toBe(false),
  );
  it("requires the complete matrix and bounds history", () => {
    expect(configuration({ ...cfg, routes: matrix.slice(1) })).toBe(false);
    expect(configuration({ ...cfg, history: Array(21).fill(null) })).toBe(
      false,
    );
  });
  it("binds the receipt and review to the proposal", () => {
    expect(decision(cmd)).toBe(true);
    expect(reviewed(review, proposal)).toBe(true);
    expect(recorded(receipt, cmd)).toBe(true);
    expect(reviewed({ ...review, proposed: [] }, proposal)).toBe(false);
    expect(recorded({ ...receipt, approved: [] }, cmd)).toBe(false);
    expect(recorded({ ...receipt, request_key: target }, cmd)).toBe(false);
    expect(recorded({ ...receipt, revision: 2 }, cmd)).toBe(false);
  });
  it("rejects tenant or mode overrides before calling the database", async () => {
    const call = vi.fn();
    for (const body of [
      { ...cmd, target: key },
      { ...cmd, mode: "commit" },
    ]) {
      expect(
        (await workspaceCapturePolicy(post(body), target, "receipt", call))
          .status,
      ).toBe(400);
    }
    expect(call).not.toHaveBeenCalled();
  });
  it("recovers read-only using the original key and exact routes", async () => {
    const call = vi.fn(async () => Response.json({ recorded: false }));
    const r = await workspaceCapturePolicy(post(cmd), target, "receipt", call);
    expect(call).toHaveBeenCalledWith("capture_decision", {
      target,
      ...cmd,
      mode: "receipt",
    });
    expect(await r.json()).toEqual({ recorded: false });
    expect(r.headers.get("Cache-Control")).toContain("no-store");
  });
  it("retries a serialization conflict with exactly the same arguments", async () => {
    const call = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ code: "40001" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json(receipt));
    expect(
      (await workspaceCapturePolicy(post(cmd), target, "commit", call)).status,
    ).toBe(200);
    expect(call.mock.calls[0]).toEqual(call.mock.calls[1]);
  });
  it("treats an unrelated or partial success response as unverified", async () => {
    const r = await workspaceCapturePolicy(
      post(cmd),
      target,
      "commit",
      async () => Response.json({ recorded: true }),
    );
    expect(r.status).toBe(503);
  });
});
