import { setTimeout, clearTimeout } from "node:timers";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { performance } from "node:perf_hooks";
import { Buffer } from "node:buffer";

let armed,
  running = false;
export function delayCommit(side) {
  assert.ok(running && !armed);
  const sample = { side };
  armed = sample;
  return sample;
}
export async function startBudgetProxy(
  provider = "http://127.0.0.1:56321",
  decision = false,
) {
  assert.match(provider, /^http:\/\/(?:127\.0\.0\.1:\d+|127\.0\.0\.2:(?:56821|57021|57121))$/);
  const path = decision
    ? "/rest/v1/rpc/reserve_request_decision"
    : "/rest/v1/rpc/reserve_commit_assisted_creation";
  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    try {
      const parts = [];
      for await (const p of req) parts.push(p);
      const body = Buffer.concat(parts),
        args = JSON.parse(body);
      const sample = (
        decision
          ? args.action === "commit"
          : args.capture && args.receipt_only === false
      )
        ? armed
        : null;
      if (sample) {
        armed = null;
        sample.key = decision ? args.operation : args.request_key;
        sample.started = performance.now();
      }
      function withhold() {
        // Always bound the fixture even if the tested transport loses its deadline.
        const timer = setTimeout(() => res.writeHead(504).end(), 8500);
        res.once("close", () => {
          clearTimeout(timer);
        });
      }
      if (sample?.side === "before") {
        withhold();
        return;
      }
      const upstream = await globalThis.fetch(provider + path, {
        method: "POST",
        body,
        headers: {
          authorization: req.headers.authorization,
          apikey: req.headers.apikey,
          "Content-Type": "application/json",
        },
        signal: globalThis.AbortSignal.timeout(8000),
      });
      const bytes = Buffer.from(await upstream.arrayBuffer());
      if (sample?.side === "after" && upstream.ok) {
        sample.committed = true;
        withhold();
        return;
      }
      res
        .writeHead(upstream.status, { "Content-Type": "application/json" })
        .end(bytes);
    } catch {
      if (!res.destroyed) res.writeHead(502).end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  running = true;
  return {
    port: server.address().port,
    close() {
      running = false;
      armed = null;
      server.closeAllConnections();
      server.close();
    },
  };
}
