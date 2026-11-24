import assert from "node:assert/strict";
import console from "node:console";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { URL } from "node:url";
import { bookingTransport } from "./public-booking.mjs";
import { mutate, referenceBook } from "./commit-acceptance.mjs";
import { committed } from "../practitioner-schedules/engine-fixture.mjs";
import { listen } from "./server.mjs";
import { keyFile, decision } from "./fixture.mjs";
import { futureMonday, takeTime } from "./proposal-acceptance.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";
export async function commitBrowser(f, ids) {
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const key = readFileSync(keyFile, "utf8"),
    stack = dirname(keyFile),
    out = resolve(".tmp/edge-evidence");
  mkdirSync(out, { recursive: true });
  try {
    for (const [label, viewport] of [
      ["desktop", { width: 1280, height: 860 }],
      ["mobile", { width: 390, height: 844 }],
    ]) {
      const ctx = await browser.newContext({ viewport }),
        tab = await ctx.newPage();
      const errors = [];
      tab.on("pageerror", (err) => errors.push(err.message));
      let dropped = false;
      const lose = () => {
        if (label === "mobile" && !dropped) {
          dropped = true;
          return true;
        }
        return false;
      };
      let lookupUnavailable = false;
      const open = (port) =>
        listen(key, port, stack, undefined, undefined, lose, (options) => {
          const writer = bookingTransport(options);
          return {
            ...writer,
            recover(...args) {
              if (lookupUnavailable) throw Error("fixture receipt outage");
              return writer.recover(...args);
            },
          };
        });
      let server = await open(0);
      const port = server.address().port,
        origin = "http://127.0.0.1:" + port;
      const stop = async () => {
        server.closeAllConnections();
        await new Promise((done) => server.close(done));
      };
      const click = (name) =>
        tab.getByRole("button", { name, exact: true }).click();
      const heading = (name) =>
        tab.getByRole("heading", { name, exact: true }).waitFor();
      const snap = async (stage) => {
        assert(
          await tab.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
        );
        await tab.screenshot({
          path: join(out, label + "-commit-" + stage + ".png"),
          fullPage: true,
        });
      };
      const pubCount = () =>
        Number(
          sql(
            `select count(*) from reserve_internal.public_booking_receipts where tenant_id='${f.target}'`,
          ),
        );
      const before = pubCount();
      try {
        await tab.goto(origin + "/catalogue/alder-clay");
        await tab.getByRole("link", { name: /^Wheel introduction/ }).click();
        await tab.getByRole("link", { name: /^Mara Ellis/ }).click();
        // Keep each viewport independent of the M5.2/M5.3 stale-slot fixtures.
        const offset = label === "desktop" ? 35 : 36;
        const browserDate = new Date(
          Date.parse(futureMonday() + "T12:00Z") + offset * 86400000,
        )
          .toISOString()
          .slice(0, 10);
        await tab.getByLabel("Date at this location").fill(browserDate);
        await click("Show times");
        async function pick() {
          await tab.locator(".time-grid a").first().click();
          const start = Number(new URL(tab.url()).searchParams.get("start"));
          await tab
            .getByRole("link", { name: /Continue to customer details/ })
            .press("Enter");
          return start;
        }
        const start = await pick();
        await tab.getByLabel("First name", { exact: true }).fill("Ash");
        await tab.getByLabel("Surname", { exact: true }).fill("Clay");
        await tab.getByLabel("Booking email").fill("ash@example.invalid");
        await click("Continue to questions");
        const radio = (id, v) =>
          tab.locator('input[name^="item_' + id + '_"][value="' + v + '"]');
        for (const [id, v] of [
          [ids.material, "clay"],
          [ids.terms, "yes"],
          [ids.privacy, "yes"],
          [ids.marketing, "no"],
        ])
          await radio(id, v).check();
        await click("Review booking information");
        await heading("Review your booking information");
        if (label === "desktop") {
          await takeTime(f, start);
          await click("Book appointment");
          await heading("Choose a date and time");
          assert(!new URL(tab.url()).searchParams.has("start"));
          await pick();
          assert.equal(
            await tab.getByLabel("Booking email").inputValue(),
            "ash@example.invalid",
          );
          await click("Continue to questions");
          assert(await radio(ids.terms, "yes").isChecked());
          await click("Review booking information");
        }
        const book = tab.getByRole("button", { name: "Book appointment" });
        await book.focus();
        await tab.keyboard.press("Tab");
        await tab.keyboard.press("Shift+Tab");
        assert.equal(
          await book.evaluate(
            (el) =>
              el === globalThis.document.activeElement &&
              globalThis.getComputedStyle(el).outlineStyle === "solid",
          ),
          true,
        );
        await snap("review");
        assert.equal(pubCount(), before);
        if (label === "desktop") {
          // Independent HTTP submission of the exact rendered form races the real keyboard submit.
          const nonce = await tab
            .locator('form[data-commit] input[name="nonce"]')
            .inputValue();
          const [, response] = await Promise.all([
            book.press("Enter"),
            ctx.request.post(origin + "/proposal/alder-clay", {
              form: { nonce, action: "book" },
              headers: { Origin: origin },
              maxRedirects: 0,
            }),
          ]);
          assert.equal(response.status(), 303);
        } else {
          await book.press("Enter");
          await tab
            .waitForURL(
              (u) =>
                u.href.startsWith("chrome-error:") ||
                u.href.startsWith("edge-error:"),
              { timeout: 2000 },
            )
            .catch(() => {});
          assert(dropped);
          assert.equal(pubCount(), before + 1);
          await stop();
          await ctx.clearCookies({ name: "reserve_proposal" });
          decision(f.target, { revoked_at: "2020-01-02T00:00Z" });
          server = await open(port);
          await tab.goto(origin + "/proposal/alder-clay");
        }
        await heading("Appointment booked");
        const main = await tab.locator("main").innerText();
        const ref = main.match(/VR-[A-F0-9]{20}/)?.[0];
        assert(ref);
        assert.equal(
          sql(
            `select count(*) from reserve_internal.appointments where tenant_id='${f.target}' and booking_ref='${ref}' and booking_source='PUBLIC_BOOKING'`,
          ),
          "1",
        );
        assert(!main.includes(f.mara) && !main.includes("ash@example.invalid"));
        await snap("confirmation");
        await tab.reload();
        await heading("Appointment booked");
        assert((await tab.locator("main").innerText()).includes(ref));
        assert.equal(pubCount(), before + 1);
        // Read the historical receipt after a genuine authenticated operator change.
        committed(
          await mutate(f, "cancelled", referenceBook(ref), 1, {
            reason: "CUSTOMER_REQUEST",
          }),
        );
        await tab.reload();
        assert(
          (await tab.locator("main").innerText()).includes(
            "original booking confirmation",
          ),
        );
        assert((await tab.locator("main").innerText()).includes(ref));
        await snap("historical");
        lookupUnavailable = true;
        await tab.reload();
        await heading("Check booking status");
        assert.equal(
          await tab
            .getByRole("button", { name: "Book another appointment" })
            .count(),
          0,
        );
        await snap("status");
        lookupUnavailable = false;
        await tab.getByRole("link", { name: "Check this booking" }).click();
        await heading("Appointment booked");
        if (label === "mobile") decision(f.target);
        const another = tab.getByRole("button", {
          name: "Book another appointment",
        });
        await another.focus();
        await another.press("Enter");
        await tab.getByRole("link", { name: /^Wheel introduction/ }).click();
        await tab.getByRole("link", { name: /^No preference/i }).click();
        await tab.getByLabel("Date at this location").fill(browserDate);
        await click("Show times");
        const noon = Date.parse(browserDate + "T12:00:00+02:00");
        await tab.locator('.time-grid a[href$="start=' + noon + '"]').click();
        await tab
          .getByRole("link", { name: /Continue to customer details/ })
          .press("Enter");
        await tab.getByLabel("First name", { exact: true }).fill("Ash");
        await tab.getByLabel("Surname", { exact: true }).fill("Clay");
        await tab.getByLabel("Booking email").fill("ash@example.invalid");
        await click("Continue to questions");
        for (const [id, v] of [
          [ids.material, "clay"],
          [ids.terms, "yes"],
          [ids.privacy, "yes"],
          [ids.marketing, "no"],
        ])
          await radio(id, v).check();
        await click("Review booking information");
        assert.equal(await tab.getByRole("status").count(), 1);
        await tab
          .getByRole("button", { name: "Book appointment" })
          .press("Enter");
        await heading("Appointment booked");
        const next = await tab.locator("main").innerText();
        const newRef = next.match(/VR-[A-F0-9]{20}/)?.[0];
        assert(newRef && newRef !== ref && next.includes("No preference"));
        assert.equal(
          sql(
            `select staff_id from reserve_internal.appointments where id='${referenceBook(newRef)}'`,
          ),
          f.hidden,
        );
        assert.equal(pubCount(), before + 2);
        await snap("repeat");
        assert.deepEqual(errors, []);
        console.log(
          "PASS Edge repeat",
          label,
          "original receipt after operator cancellation, uncertain lookup and same-browser hidden No Preference commitment",
        );
        console.log(
          "PASS committed Edge",
          browser.version(),
          label,
          viewport.width + "x" + viewport.height,
          label === "mobile"
            ? "lost HTTP response, listener restart, draft removal and revoked-authority receipt recovery"
            : "genuine stale slot, preserved details, keyboard and concurrent HTTP duplicate",
          "one canonical booking, refresh, no overflow or page errors",
        );
      } finally {
        if (label === "mobile") decision(f.target);
        await ctx.close();
        await stop();
      }
    }
  } finally {
    await browser.close();
  }
}
