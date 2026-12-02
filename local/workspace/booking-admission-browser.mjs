import assert from "node:assert/strict";
import { join } from "node:path";
import console from "node:console";

export async function admissionBrowser({
  page,
  first,
  second,
  path,
  out,
  a,
  b,
  authenticate,
}) {
  const section = page.locator(".admission-settings");
  const button = (name) => section.getByRole("button", { name, exact: true });
  const open = async (tenant) => {
    await page.goto(path(tenant, "settings"));
    await button("Open booking admission").click();
    await section.getByText(/Admission revision/).waitFor();
  };
  const mode = section.getByLabel("Admission mode");
  const services = section.getByLabel("Admission applies to");
  const suspension = section.getByLabel("Suspend all public submissions");
  const review = () => button("Review admission change").click();
  const confirm = async () => {
    await button("Confirm admission change").click();
    await section.getByText(/Saved booking admission at revision/).waitFor();
  };
  await open(first);
  await mode.selectOption("APPROVAL_REQUIRED");
  await review();
  await button("Discard admission change").click();
  assert.notEqual(await mode.inputValue(), "APPROVAL_REQUIRED");
  await mode.selectOption("APPROVAL_REQUIRED");
  await review();
  await section
    .getByText("Approval required · Public submission enabled", { exact: true })
    .waitFor();
  for (const [device, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await section.evaluate((el) => el.scrollIntoView({ block: "start" }));
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "booking-admission-" + device + ".png"),
    });
  }
  const url = "**/admission/commit";
  await page.route(
    url,
    async (route) => {
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm admission change").click();
  await section.getByText(/response could not be verified/).waitFor();
  await authenticate(page, b);
  await open(second);
  assert.equal(await button("Check admission receipt").count(), 0);
  await authenticate(page, a);
  await open(first);
  await button("Check admission receipt").click();
  await section.getByText(/Saved booking admission at revision/).waitFor();
  const service = await services.locator("option").nth(1).getAttribute("value");
  await services.selectOption(service);
  await mode.selectOption("INSTANT");
  await review();
  await confirm();
  await suspension.check();
  await review();
  await confirm();
  await services.selectOption(service);
  await section
    .getByText("Current effective mode · Suspended", { exact: true })
    .waitFor();
  await mode.selectOption("");
  await review();
  await confirm();
  await suspension.uncheck();
  await review();
  await confirm();
  await services.selectOption(service);
  await section
    .getByText("Current effective mode · Approval required", { exact: true })
    .waitFor();
  assert.ok((await section.getByRole("listitem").count()) >= 5);
  await page.setViewportSize({ width: 1280, height: 860 });
  console.log(
    "PASS reviewed business default, recovered lost response with subject isolation, Service override and inheritance, suspension/restoration and three responsive screenshots",
  );
}
