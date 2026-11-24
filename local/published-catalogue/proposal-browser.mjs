import assert from "node:assert/strict";
import console from "node:console";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { URL } from "node:url";
import { listen } from "./server.mjs";
import { keyFile } from "./fixture.mjs";
import { revise } from "./form-fixture.mjs";
import { futureMonday, takeTime } from "./proposal-acceptance.mjs";

export async function proposalBrowser(f, ids) {
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const out = resolve(".tmp/edge-evidence");
  mkdirSync(out, { recursive: true });
  try {
    for (const [size, viewport] of [
      ["desktop", { width: 1280, height: 860 }],
      ["mobile", { width: 390, height: 844 }],
    ]) {
      const server = await listen(readFileSync(keyFile, "utf8"));
      const origin = "http://127.0.0.1:" + server.address().port;
      const ctx = await browser.newContext({ viewport });
      const tab = await ctx.newPage(),
        errors = [];
      tab.on("pageerror", (e) => errors.push(e.message));
      tab.on("request", (r) => assert(!r.url().includes("example.invalid")));
      const snap = async (name) => {
        assert(
          await tab.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
        );
        await tab.screenshot({
          path: join(out, size + "-proposal-" + name + ".png"),
          fullPage: true,
        });
      };
      const button = (name) => tab.getByRole("button", { name, exact: true });
      const heading = (name) =>
        tab.getByRole("heading", { name, exact: true }).waitFor();
      const radio = (id, value) =>
        tab.locator('input[name^="item_' + id + '_"][value="' + value + '"]');
      try {
        await tab.goto(origin + "/catalogue/alder-clay");
        await tab.getByRole("link", { name: /^Wheel introduction/ }).click();
        await tab.getByRole("link", { name: /^Mara Ellis/ }).click();
        await tab.getByLabel("Date at this location").fill(futureMonday());
        await button("Show times").click();
        await tab.locator(".time-grid a").first().click();
        const selected = Number(new URL(tab.url()).searchParams.get("start"));
        const next = () =>
          tab
            .getByRole("link", { name: /Continue to customer details/ })
            .press("Enter");
        await next();
        await heading("Customer details");
        await button("Continue to questions").press("Enter");
        assert(
          await tab
            .locator('[name="first"]')
            .evaluate((el) => !el.validity.valid),
        );
        await tab.getByLabel("First name", { exact: true }).fill("Ash");
        await tab.getByLabel("Surname", { exact: true }).fill("Clay");
        await tab.getByLabel("Booking email").fill("ash@example.invalid");
        if (size === "mobile") {
          await tab.getByLabel("Who is the booking for?").selectOption("other");
          await tab.locator("summary").click();
          await tab.getByLabel("Participant first name").fill("Jo");
          await tab.getByLabel("Participant surname").fill("Clay");
          await tab.getByLabel("Claimed relationship").selectOption("carer");
        }
        await tab.getByLabel("Booking email").focus();
        await tab.keyboard.press("Tab");
        assert.equal(
          await tab
            .locator(":focus")
            .evaluate((el) => globalThis.getComputedStyle(el).outlineStyle),
          "solid",
        );
        await snap("details");
        await button("Continue to questions").click();
        await heading("Questions and acknowledgements");
        assert.equal(
          await tab.locator('input[type="radio"]:checked').count(),
          0,
        );
        await radio(ids.material, "clay").check();
        await radio(ids.marketing, "no").check();
        await button("Review booking information").press("Enter");
        assert((await tab.locator("input[required]:invalid").count()) > 0);
        await radio(ids.privacy, "yes").check();
        await radio(ids.terms, "no").check();
        await button("Review booking information").click();
        await tab.getByRole("alert").waitFor();
        await radio(ids.material, "clay").check();
        await radio(ids.privacy, "yes").check();
        await radio(ids.terms, "yes").check();
        await radio(ids.marketing, "no").check();
        await snap("questions");
        await button("Review booking information").click();
        await heading("Review your booking information");
        assert.match(await tab.locator("main").innerText(), /Declined/);
        if (size === "mobile")
          assert.match(await tab.locator("main").innerText(), /Jo Clay/);
        await snap("review");
        await button("Edit customer details").click();
        assert.equal(
          await tab.getByLabel("Booking email").inputValue(),
          "ash@example.invalid",
        );
        await button("Continue to questions").click();
        await button("Review booking information").click();
        revise(f, ids.terms);
        await tab.reload();
        await heading("Questions and acknowledgements");
        assert.equal(await radio(ids.terms, "yes").isChecked(), false);
        assert.equal(await radio(ids.privacy, "yes").isChecked(), true);
        await snap("revised");
        await radio(ids.terms, "yes").check();
        await button("Review booking information").click();
        await heading("Review your booking information");
        await takeTime(f, selected);
        await tab.reload();
        await heading("Choose a date and time");
        assert(!new URL(tab.url()).searchParams.has("start"));
        await tab.locator(".time-grid a").first().click();
        await next();
        assert.equal(
          await tab.getByLabel("Booking email").inputValue(),
          "ash@example.invalid",
        );
        await snap("recovered");
        await button("Discard proposal").click();
        await heading("Choose a service");
        assert.deepEqual(errors, []);
        console.log(
          "PASS proposal Edge",
          browser.version(),
          size,
          viewport.width + "x" + viewport.height,
          "validation, explicit choices, review, edit, revised policy, real stale slot, preserved details, no overflow or page errors",
        );
      } finally {
        await ctx.close();
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      }
    }
  } finally {
    await browser.close();
  }
}
