import assert from "node:assert/strict";
import console from "node:console";
import { join } from "node:path";

export async function captureBrowser({
  page,
  first,
  second,
  path,
  out,
  a,
  b,
  authenticate,
}) {
  const open = async (target) => {
    await page.goto(path(target, "settings"));
    await page
      .getByRole("button", { name: "Open capture policies", exact: true })
      .click();
  };
  const section = page.locator(".capture-settings"),
    btn = (name) => section.getByRole("button", { name, exact: true });
  await open(first);
  const toggle = section.getByLabel("Cancellation policy · In person");
  await toggle.check();
  await btn("Review policy changes").click();
  await section
    .getByRole("heading", { name: "Review capture policy changes" })
    .waitFor();
  await btn("Discard policy changes").click();
  assert.equal(await toggle.isChecked(), false);
  await toggle.check();
  await btn("Review policy changes").click();
  const row = section.getByRole("row", {
    name: /Cancellation policy · In person/,
  });
  await row.getByRole("cell", { name: "Approved" }).waitFor();
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await section.evaluate(el => el.scrollIntoView({block:"start"}));
    await page.screenshot({
      path: join(out, "capture-policy-" + name + ".png"),
    });
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
  }
  const url = "**/capture-policies/commit";
  await page.route(url, (r) => r.abort("failed"), { times: 1 });
  await btn("Confirm policy changes").click();
  await btn("Check policy receipt").waitFor();
  await open(first);
  await btn("Check policy receipt").click();
  await section.getByText(/No receipt yet/).waitFor();
  await page.route(
    url,
    async (r) => {
      const res = await r.fetch();
      assert.equal(res.status(), 200, await res.text());
      await r.abort("failed");
    },
    { times: 1 },
  );
  await btn("Retry confirmed change").click();
  await section.getByText(/response could not be verified/).waitFor();
  await authenticate(page, b);
  await open(second);
  await section.getByText(/Configuration revision/).waitFor();
  assert.equal(await btn("Check policy receipt").count(), 0);
  await authenticate(page, a);
  await open(first);
  await btn("Check policy receipt").click();
  await section.getByText(/Saved capture policies at revision/).waitFor();
  assert.ok(await toggle.isChecked());
  await toggle.uncheck();
  await btn("Review policy changes").click();
  await btn("Confirm policy changes").click();
  await section.getByText(/Saved capture policies at revision/).waitFor();
  assert.equal(await toggle.isChecked(), false);
  await page.setViewportSize({ width: 1280, height: 860 });
  console.log(
    "PASS capture policy review and discard, three responsive screenshots, lost request, lost response, reload, subject switch, withdrawal and history",
  );
}
