import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { URLSearchParams } from "node:url";
import { listen } from "./server.mjs";
import { keyFile } from "./fixture.mjs";
export async function guestBrowser({
  stack,
  site,
  q,
  date,
  day,
  policy,
  resetAttempts,
  mailbox,
  deliver,
}) {
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const browser = await chromium.launch({
    channel: process.platform === "win32" ? "msedge" : "chromium",
    headless: true,
  });
  const out = resolve(".tmp/guest-evidence");
  mkdirSync(out, { recursive: true });
  const key = readFileSync(keyFile, "utf8").trim();
  try {
    for (const [device, width, height] of [
      ["desktop", 1280, 860],
      ["mobile", 390, 844],
    ]) {
      const request = device === "desktop";
      if (!request) await policy("INSTANT");
      resetAttempts();
      const ctx = await browser.newContext({ viewport: { width, height } }),
        page = await ctx.newPage(),
        errors = [];
      page.on("pageerror", () => errors.push("page error"));
      let drop = !request;
      const open = (port) =>
        listen(
          key,
          port,
          stack,
          undefined,
          undefined,
          () => {
            if (!drop) return false;
            drop = false;
            return true;
          },
          undefined,
          deliver,
        );
      let server = await open(0);
      const port = server.address().port,
        origin = "http://127.0.0.1:" + port,
        path = "/proposal/" + site;
      const close = async () => {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      };
      const button = (name) => page.getByRole("button", { name, exact: true });
      const snap = async (name) => {
        assert.ok(
          await page.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
        );
        await page.screenshot({
          path: join(out, device + "-" + name + ".png"),
          fullPage: true,
        });
      };
      try {
        const email = device + "@example.invalid",
          start = day.starts.at(-2);
        const params = new URLSearchParams({
          version: q.version,
          service: q.service,
          location: q.location,
          staff: q.staff,
          date,
          start,
        });
        await page.goto(origin + path + "?" + params);
        await page.getByLabel("First name", { exact: true }).fill("Synthetic");
        await page.getByLabel("Surname", { exact: true }).fill("Guest");
        await page.getByLabel("Booking email").fill(email);
        await button("Continue to questions").click();
        await button("Send verification code").click();
        await page.getByLabel("Verification code", { exact: true }).waitFor();
        await snap("verify");
        await page
          .getByLabel("Verification code", { exact: true })
          .fill(mailbox.get(email));
        await button("Verify email").click();
        await button("Review booking information").click();
        const submit = button(
          request ? "Submit booking request" : "Book appointment",
        );
        await submit.waitFor();
        if (request) {
          // Simulate a confirmed submit that never reached the original worker.
          await close();
          server = await open(port);
          await page.goto(origin + path);
          await button("Retry reviewed submission").click();
          await page.getByText("Status: PENDING", { exact: true }).waitFor();
          await snap("pending");
          await page.getByLabel("I want to withdraw this request").check();
          await button("Withdraw booking request").click();
          await page.getByText("Status: WITHDRAWN", { exact: true }).waitFor();
        } else {
          await submit.click();
          await close();
          server = await open(port);
          await page.goto(origin + path);
          await page
            .getByRole("heading", { name: "Appointment booked", exact: true })
            .waitFor();
          await snap("booked");
        }
        assert.deepEqual(errors, []);
        assert.equal(page.url(), origin + path);
      } finally {
        await close();
        await ctx.close();
      }
    }
  } finally {
    await browser.close();
  }
  console.log(
    "PASS desktop request with independent worker restart, explicit withdrawal, mobile instant lost-response recovery and responsive screenshots",
  );
}
