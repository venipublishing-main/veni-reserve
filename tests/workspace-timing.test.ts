import { expect, it } from "vitest";
import { WorkspaceTiming } from "../app/lib/workspace-timing.server";

it("preserves an upstream failure and uses a fresh correlation ID per request", async () => {
  const metrics = new WorkspaceTiming();
  const res = await metrics.measure(
    "rpc",
    async () =>
      new Response("Unavailable", {
        status: 503,
        headers: { "Cache-Control": "private, no-store" },
      }),
  );
  const result = metrics.finish(res);
  expect(result.status).toBe(503);
  expect(await result.text()).toBe("Unavailable");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-reserve-rpc-count")).toBe("1");
  expect(result.headers.get("server-timing")).toMatch(
    /^account;dur=[\d.]+, context;dur=[\d.]+, rpc;dur=[\d.]+, worker;dur=[\d.]+$/,
  );
  expect(result.headers.get("x-reserve-request")).toBe(metrics.correlation);
  expect(new WorkspaceTiming().correlation).not.toBe(metrics.correlation);
});
