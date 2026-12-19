import assert from "node:assert/strict";
import console from "node:console";
import { workerOrigin } from "../../practitioner-schedules/fixture.mjs";

export async function seriesBrowser(practice) {
  const page = practice.worker.page;
  const root = workerOrigin + "/app/tenants/" + practice.target + "/";
  const button = (name) => page.getByRole("button", { name, exact: true });
  const day = (n) =>
    new Date(Date.parse(practice.date) + n * 86400000)
      .toISOString()
      .slice(0, 10);
  const shot = async (name) =>
    page.screenshot({
      path: ".tmp/m629-reception-series-" + name + ".png",
      fullPage: true,
    });
  await page.goto(root + "booking");
  await button("Register new customer").click();
  await page.getByLabel("Given name").fill("Tara");
  await page.getByLabel("Surname").fill("Forest");
  await page
    .getByLabel("Email (optional)")
    .fill("tara.qualification@example.invalid");
  await button("Review registration").click();
  await button("Confirm distinct customer registration").click();
  await button("Finish registration").click();
  await page
    .getByLabel("Full name, email, phone or customer ID")
    .fill("tara.qualification@example.invalid");
  await button("Find customer").click();
  await page.getByRole("button", { name: /Tara Forest/ }).click();
  for (const label of ["Lens fitting", "Main practice", "Dr Linden"])
    await button(label).click();
  await page.getByText("Repeat weekly", { exact: true }).click();
  await page.getByLabel("First date").fill(day(26));
  await page.getByLabel("Through date (inclusive)").fill(day(33));
  const name = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
    new Date(day(26)).getUTCDay()
  ];
  await page.getByLabel(name, { exact: true }).check();
  await page.getByLabel("Local start time").fill("13:15");
  await button("Preview visits").click();
  await button("Apply 2 visits").waitFor();
  assert.equal(await button("Apply 2 visits").isDisabled(), true);
  await shot("preview");
  await page.getByLabel(/Apply only the available visits/).check();
  await page.route(
    "**/creation/commit",
    async (route) => {
      const response = await route.fetch();
      assert.ok(response.ok(), "Booking persisted before the lost response");
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Apply 2 visits").click();
  await button("Apply 1 visit").waitFor();
  await page.reload();
  await button("Check saved results").click();
  await button("Apply 1 visit").waitFor();
  await shot("recovery");
  await page.getByLabel(/Apply only the available visits/).check();
  await button("Apply 1 visit").click();
  await page.getByText("All selected changes saved.").waitFor();
  const links = page.getByRole("link", { name: /Saved · Open appointment/ });
  assert.equal(await links.count(), 2);
  const first = await links.first().getAttribute("href");
  await button("Close review").click();
  await page.goto(root + "calendar?view=Day&day=" + day(26));
  await page
    .getByText("Weekly series · Visit 1", { exact: true })
    .first()
    .waitFor();
  await shot("calendar");
  const pending = async (email, name, offset = 25, through = 32) => {
    await page.goto(root + "booking");
    await page.getByLabel("Full name, email, phone or customer ID").fill(email);
    await button("Find customer").click();
    await page.getByRole("button", { name }).click();
    for (const label of ["Lens fitting", "Main practice", "Dr Linden"])
      await button(label).click();
    await page.getByText("Repeat weekly", { exact: true }).click();
    await page.getByLabel("First date").fill(day(offset));
    await page.getByLabel("Through date (inclusive)").fill(day(through));
    const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][
      new Date(day(offset)).getUTCDay()
    ];
    await page.getByLabel(dow, { exact: true }).check();
    await page.getByLabel("Local start time").fill("13:15");
    await button("Preview visits").click();
  };
  const customer = "tara.qualification@example.invalid";
  await pending(customer, /Tara Forest/, 26, 40);
  await button("Apply 1 visit").waitFor();
  assert.equal(await button("Apply 1 visit").isDisabled(), true);
  assert.equal(await page.locator(".ws-series li").count(), 3);
  await shot("partial");
  for (const [email, name] of [
    [customer, /Tara Forest/],
    ["max@example.invalid", /Max Lake/],
  ]) {
    await pending(email, name);
    await button("Apply 2 visits").waitFor();
    await page.route("**/creation/commit", (route) => route.abort("failed"), {
      times: 1,
    });
    await page.getByLabel(/Apply only the available visits/).check();
    await button("Apply 2 visits").click();
    await button("Keep for recovery").waitFor();
    await page.getByText(/Series paused/).waitFor();
  }
  await page.reload();
  const reviews = page.getByRole("region", { name: "Series review" });
  for (let i = 0; i < 2; i++)
    await reviews
      .nth(i)
      .getByRole("button", { name: "Check saved results" })
      .click();
  for (const name of ["Tara Forest", "Max Lake"])
    await reviews.filter({ hasText: name }).first().waitFor();
  assert.equal(await reviews.getByRole("link").count(), 0);
  await shot("pending");
  const tara = reviews.filter({ hasText: "Tara Forest" });
  const ref = await tara.locator("code").textContent();
  const tab = await page.context().newPage();
  await tab.goto(root + "today");
  const stale = tab
    .getByRole("region", { name: "Series review" })
    .filter({ hasText: ref });
  // Only the reference is available before the authenticated lookup.
  await tab
    .getByRole("region", { name: "Series review" })
    .filter({ hasText: ref })
    .getByText("Check saved results")
    .click();
  await stale
    .getByText(/Tara Forest/)
    .first()
    .waitFor();
  const finish = async (region) => {
    await region.getByLabel(/Stop all unsaved changes permanently/).check();
    await region.getByText("Stop remainder", { exact: true }).click();
    await region.getByText(/Remainder stopped/).waitFor();
  };
  // An unavailable receipt is not evidence that the operation can be retired.
  await page.route("**/creation/receipt", (route) => route.abort("failed"), { times: 1 });
  await tara.getByLabel(/Stop all unsaved changes permanently/).check();
  await tara.getByText("Stop remainder", { exact: true }).click();
  await tara.getByText(/Stop unconfirmed/).waitFor();
  assert.equal(await tara.getByText(/Pending · availability/).count(), 2);
  await finish(tara);
  await stale.getByLabel(/Apply only the available visits/).check();
  await stale.getByText("Apply 2 visits", { exact: true }).click();
  await stale.getByText(/Remainder stopped/).waitFor();
  assert.equal(await stale.getByRole("link").count(), 0);
  await tab.close();
  const max = reviews.filter({ hasText: "Max Lake" });
  const lost = await max.locator("code").textContent();
  const stored = await page.evaluate(() => {
    const entries = Object.entries(globalThis.localStorage).filter(([k]) =>
      k.startsWith("vr.series."),
    );
    for (const [k] of entries) globalThis.localStorage.removeItem(k);
    return entries;
  });
  assert.equal(stored.length, 2);
  for (const [key, value] of stored) {
    assert.match(key, /^vr\.series\.[a-f0-9.-]+$/);
    assert.match(value, /^[a-f0-9-]{36}$/);
  }
  assert.match(lost, /^[a-f0-9-]{36}$/);
  await page.goto(root + "today");
  await page.getByText("Recover a series by reference").click();
  await page.getByLabel("Full operation reference").fill(lost);
  await button("Find operation").click();
  await button("Check saved results").click();
  await max.waitFor();
  await shot("reference");
  await finish(max);
  console.log(
    "PASS rendered partial preview, two precommit interruptions, stop from another tab, keys only and recovery from Today without a local index.",
  );
  await page.goto(workerOrigin + first);
  await page
    .getByText(/Booking reference ·/)
    .first()
    .waitFor();
  await page.getByText("Weekly series · Visit 1", { exact: true }).waitFor();
  await page.getByText("Change recurring visits", { exact: true }).click();
  await page.getByLabel("Series action").selectOption("move");
  await page.getByLabel("Local start time").fill("09:00");
  await button("Preview visits").click();
  await button("Apply 2 visits").waitFor();
  assert.equal(await page.getByText(/Original ·/).count(), 2);
  assert.equal(await page.getByText(/Proposed ·/).count(), 2);
  assert.deepEqual(await reviews.locator("li strong").allTextContents(), [
    "Visit 1 · Tara",
    "Visit 2 · Tara",
  ]);
  await shot("future");
  await page.getByLabel(/Apply only the available visits/).check();
  await button("Apply 2 visits").click();
  await page.getByText("All selected changes saved.").waitFor();
  await button("Close review").click();
  await page.getByText(/Weekly series · Visit 1 · Exception/).waitFor();
  await page.getByText("Change recurring visits", { exact: true }).click();
  await page.getByLabel("Series action").selectOption("remaining");
  await button("Preview visits").click();
  await button("Apply 2 visits").waitFor();
  assert.deepEqual(await reviews.locator("li strong").allTextContents(), [
    "Visit 1 · Tara",
    "Visit 2 · Tara",
  ]);
  await shot("cancel");
  await page.getByLabel(/Apply only the available visits/).check();
  await button("Apply 2 visits").click();
  await page.getByText("All selected changes saved.").waitFor();
  await button("Close review").click();
  await page.getByText(/Weekly series · Visit 1 · Exception/).waitFor();
  assert.equal(
    await page.getByText("Unsaved changes", { exact: true }).count(),
    0,
  );
  await shot("detail");
  await button("Return to Today").click();
  await page.waitForURL("**/today");
  console.log(
    "PASS rendered registration, weekly preview, interrupted first commit, reload recovery, remaining cancellation and detail exception.",
  );
}
