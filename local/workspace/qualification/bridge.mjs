// Test-only Worker transport. Forward original caller JWTs to the pinned loopback
// provider, without storing credentials, request keys, payloads or tenant IDs.
import { createServer } from "node:http";
import { once } from "node:events";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import console from "node:console";
import { instance, attempt, writes } from "./admission.mjs";
export async function bridge() {
  const workers = [instance(), instance()];
  let index = 0;
  const server = createServer(async (req, res) => {
    const arrived = performance.now();
    const match = /^\/rest\/v1\/rpc\/reserve_([a-z_]+)$/.exec(req.url);
    if (
      !match ||
      req.method !== "POST" ||
      !req.headers.authorization?.startsWith("Bearer ")
    ) {
      res.writeHead(404).end();
      return;
    }
    const disconnected = new globalThis.AbortController();
    res.once("close", () => disconnected.abort());
    try {
      const parts = [];
      for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts));
      const op = match[1];
      const result = await attempt(
        workers[index++ % 2],
        req.headers.authorization.slice(7),
        op,
        body,
        arrived + 5000,
        disconnected.signal,
      );
      const { data, ...timing } = result;
      console.log(
        "Bridge",
        JSON.stringify({ op, writes: writes.has(op), ...timing }),
      );
      res
        .writeHead(result.status || 503, { "Content-Type": "application/json" })
        .end(JSON.stringify(data));
    } catch {
      res.writeHead(503).end("{}");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    async close() {
      server.close();
      await Promise.all(workers.map((x) => x.close()));
    },
  };
}
