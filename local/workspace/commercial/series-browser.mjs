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
  await page.goto(root+"calendar?view=Day&day="+day(26));
  await page.getByText("Weekly series · Visit 1", { exact:true }).first().waitFor();
  await shot("calendar");
  await page.goto(workerOrigin + first);
  await page
    .getByText(/Booking reference ·/)
    .first()
    .waitFor();
  await page.getByText("Weekly series · Visit 1", { exact: true }).waitFor();
  await page.getByText("Change recurring visits", { exact: true }).click();
  await page.getByLabel("Series action").selectOption("remaining");
  await button("Preview visits").click();
  await button("Apply 2 visits").waitFor();
  await shot("cancel");
  await page.getByLabel(/Apply only the available visits/).check();
  await button("Apply 2 visits").click();
  await page.getByText("All selected changes saved.").waitFor();
  await button("Close review").click();
  await page.getByText(/Weekly series · Visit 1 · Exception/).waitFor();
  assert.equal(await page.getByText("Unsaved changes",{exact:true}).count(),0);
  await shot("detail");
  await button("Return to Today").click();
  await page.waitForURL("**/today");
  console.log(
    "PASS rendered registration, weekly preview, interrupted first commit, reload recovery, remaining cancellation and detail exception.",
  );
}
