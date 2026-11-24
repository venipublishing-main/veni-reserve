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
    const focus = await tab
      .locator(":focus")
      .evaluate((el) => ({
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
    await heading("Your selection");
    await width();
    assert.match(
      await tab.locator("main").innerText(),
      /Date and time selection and booking submission are not yet enabled/,
    );
    assert.equal(
      new URL(tab.url()).searchParams.get("location"),
      carried.get("location"),
    );
    await snap("named");
    await tab.goBack();
    await heading("Choose a tutor");
    await link("Change service").click();
    await heading("Choose a service");
    await link(/^Handbuilding session/).click();
    await heading("Choose a location");
    assert.equal(await link(/^Mara Ellis/).count(), 0);
    await link(/^Online studio/).click();
    await heading("Choose a tutor");
    await link(/^No preference/).click();
    await heading("Your selection");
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
    assert.match(await tab.locator("main").innerText(), /no choices available/);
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
      "keyboard, focus, service/location, named/automatic, history, reset, unavailable and no uncaught errors",
    );
  }
} finally {
  await browser.close();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
