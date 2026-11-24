import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { rpc, sql } from "../practitioner-schedules/fixture.mjs";
import { committed } from "../practitioner-schedules/engine-fixture.mjs";
import { submitOperatorBooking } from "../../app/lib/operator-booking.server.ts";
import { changeOperatorAppointment } from "../../app/lib/operator-appointment.server.ts";
import assert from "node:assert/strict";
import console from "node:console";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { listen } from "./server.mjs";

const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
  "playwright-core",
);
const stack = process.argv[2];
assert.match(
  readFileSync(join(stack, "supabase/config.toml"), "utf8"),
  /^project_id = "reserve_m32_local"/m,
);
const key = readFileSync(
  join(stack, "catalogue-publishable-key"),
  "utf8",
).trim();
export async function browserAcceptance(f) {
  const browser = await chromium.launch({ channel: "msedge", headless: true });
  const server = await listen(key);
  const base = "http://127.0.0.1:" + server.address().port;
  const root = base + "/catalogue/alder-clay";
  const output = resolve(".tmp/edge-evidence");
  mkdirSync(output, { recursive: true });
  try {
    for (const [name, viewport] of [
      ["desktop", { width: 1280, height: 860 }],
      ["mobile", { width: 390, height: 844 }],
    ]) {
      const context = await browser.newContext({ viewport });
      const tab = await context.newPage();
      const errors = [];
      tab.on("pageerror", (error) => errors.push(error.message));
      const link = (label) => tab.getByRole("link", { name: label });
      const heading = async (label) => {
        await tab.getByRole("heading", { name: label, exact: true }).waitFor();
      };
      const width = async () =>
        assert(
          await tab.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
        );
      const snap = (stage) =>
        tab.screenshot({
          path: join(output, name + "-" + stage + ".png"),
          fullPage: true,
        });
      const response = await tab.goto(root);
      assert.equal(response.status(), 200);
      await heading("Choose a service");
      await width();
      await tab.keyboard.press("Tab");
      const focus = await tab.locator(":focus").evaluate((el) => ({
        name: el.textContent,
        style: globalThis.getComputedStyle(el).outlineStyle,
        width: globalThis.getComputedStyle(el).outlineWidth,
      }));
      assert.match(focus.name, /Wheel introduction/);
      assert.equal(focus.style, "solid");
      assert.equal(focus.width, "3px");
      await snap("services");
      await tab.keyboard.press("Enter");
      await heading("Choose a tutor");
      const picked = tab
        .getByRole("definition")
        .filter({ hasText: "River studio" });
      assert.equal(await picked.count(), 1);
      assert.equal(await link("Change location").count(), 0);
      const named = link(/^Mara Ellis/);
      const carried = new URL(await named.getAttribute("href"), base)
        .searchParams;
      assert.ok(carried.get("location"));
      await named.click();
      await heading("Choose a date and time");
      const monday = new Date();
      monday.setUTCHours(12, 0, 0, 0);
      monday.setUTCDate(
        monday.getUTCDate() + ((8 - monday.getUTCDay()) % 7) + 7,
      );
      const date = monday.toISOString().slice(0, 10);
      const chooseDate = async (value) => {
        await tab.getByLabel("Date at this location").fill(value);
        await tab.getByRole("button", { name: "Show times" }).press("Enter");
        await tab.waitForURL((u) => u.searchParams.get("date") === value);
      };
      await chooseDate(date);
      await tab.locator(".time-grid a").first().waitFor();
      assert.match(
        await tab.locator(".zone").innerText(),
        /Africa\/Johannesburg/,
      );
      await width();
      await snap("named-times");
      const time = tab.locator(".time-grid a").first();
      await time.focus();
      assert.equal(
        await time.evaluate(
          (el) => globalThis.getComputedStyle(el).outlineWidth,
        ),
        "3px",
      );
      await time.press("Enter");
      await tab.locator('[aria-current="true"]').waitFor();
      assert.match(
        await tab.locator("main").innerText(),
        /No Appointment has been made. The selected time is provisional/,
      );
      assert.equal(
        new URL(tab.url()).searchParams.get("location"),
        carried.get("location"),
      );
      await snap("provisional");
      if (f) {
        const selected = Number(new URL(tab.url()).searchParams.get("start"));
        const result = await submitOperatorBooking(
          (args) => rpc(f.token, "create_operator_appointment", args),
          {
            target: f.target,
            location: f.river,
            service: f.wheel,
            customer: f.customer,
            start_ms: selected,
            selection: "NAMED",
            practitioner: f.mara,
            request_key: randomUUID(),
          },
        );
        const id = committed(result).appointment_id;
        try {
          await tab.reload();
          assert.match(
            await tab.locator("main").innerText(),
            /That time is no longer available/,
          );
          await snap("stale");
        } finally {
          committed(
            await changeOperatorAppointment(
              (op, args) => rpc(f.token, op, args),
              {
                operation: "cancelled",
                args: {
                  target: f.target,
                  booking: id,
                  expected: 1,
                  reason: "CUSTOMER_REQUEST",
                  request_key: randomUUID(),
                },
              },
            ),
          );
        }
      }
      await tab.goBack();
      await heading("Choose a date and time");
      await link("Previous day").click();
      await tab
        .getByText("No times are available on this date.", { exact: false })
        .waitFor();
      await snap("empty");
      await link("Next day").click();
      await tab.locator(".time-grid a").first().waitFor();
      if (f) {
        const toggle = (value) =>
          sql(
            "update reserve_internal.operator_booking_policies set external_busy_required=" +
              value +
              " where tenant_id='" +
              f.target +
              "' and staff_id='" +
              f.mara +
              "'",
          );
        toggle(true);
        try {
          const unavailable = await tab.reload();
          assert.equal(unavailable.status(), 503);
          await link("Try this date again").waitFor();
          await snap("unavailable");
        } finally {
          toggle(false);
        }
        await link("Try this date again").click();
        await tab.locator(".time-grid a").first().waitFor();
      }
      await link("Change service").click();
      await heading("Choose a service");
      await link(/^Handbuilding session/).click();
      await heading("Choose a location");
      assert.equal(await link(/^Mara Ellis/).count(), 0);
      await link(/^Online studio/).click();
      await heading("Choose a tutor");
      await link(/^No preference/).click();
      await heading("Choose a date and time");
      assert(!new URL(tab.url()).searchParams.has("start"));
      await chooseDate(date);
      await tab.locator(".time-grid a").first().waitFor();
      const selected = new URL(tab.url()).searchParams;
      assert.equal(selected.get("mode"), "NO_PREFERENCE");
      assert.equal(selected.get("staff"), null);
      assert.notEqual(selected.get("location"), carried.get("location"));
      await width();
      await snap("no-preference");
      await link("Change location").click();
      await heading("Choose a location");
      assert(!new URL(tab.url()).searchParams.has("mode"));
      await link(/Back/).click();
      await heading("Choose a service");
      await link(/^Studio consultation/).click();
      assert.match(
        await tab.locator("main").innerText(),
        /no choices available/,
      );
      assert.equal(await link(/^No preference/).count(), 0);
      const absent = await tab.goto(base + "/catalogue/unknown-studio");
      assert.equal(absent.status(), 404);
      await heading("Booking page unavailable");
      await width();
      assert(
        !(await tab.locator("body").innerText()).includes("Alder Clay Studio"),
      );
      assert.deepEqual(errors, []);
      await context.close();
      console.log(
        "PASS Edge",
        browser.version(),
        name,
        viewport.width + "x" + viewport.height,
        f ? "keyboard/focus, named/delegated times, date navigation, empty/source failure, stale refresh after operator commit, provisional selection, back/reset, zero uncaught errors" : "keyboard/focus, date navigation, times, provisional selection, back/reset, zero uncaught errors",
      );
    }
  } finally {
    await browser.close();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  }
}
if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await browserAcceptance();
