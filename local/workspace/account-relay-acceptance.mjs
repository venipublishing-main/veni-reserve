// Exercise only the disposable browser's alternate local transport.
import assert from "node:assert/strict";
import console from "node:console";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import process from "node:process";
import { bindAccount } from "./interactive-account.mjs";
import {
  localProvider,
  workerOrigin,
} from "../practitioner-schedules/fixture.mjs";

const server = createServer((req, res) => {
  if (req.url === "/interrupted") return req.socket.destroy();
  res.writeHead(200, { "content-type": "text/plain" }).end("healthy");
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
let browser;
try {
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  browser = await chromium.launch({
    channel: process.platform === "win32" ? "msedge" : "chromium",
    headless: true,
  });
  const context = await browser.newContext();
  await bindAccount(
    context,
    process.argv[3],
    {
      ...localProvider,
      transportOrigin: "http://127.0.0.1:" + server.address().port,
    },
    "synthetic-transport",
    workerOrigin,
  );
  const page = await context.newPage();
  const failed = await page.goto(localProvider.origin + "/interrupted");
  assert.equal(failed.status(), 502);
  assert.equal(await failed.text(), "Account transport unavailable");
  const recovered = await page.goto(localProvider.origin + "/health");
  assert.equal(recovered.status(), 200);
  assert.equal(await recovered.text(), "healthy");
  console.log(
    "PASS browser received a failed local transport response and recovered on the next read",
  );
} finally {
  await browser?.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
