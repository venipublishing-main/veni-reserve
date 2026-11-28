import assert from "node:assert/strict";
import console from "node:console";
import { join } from "node:path";
export async function registrationBrowser({
  page,
  sql,
  first,
  second,
  path,
  out,
  a,
  b,
  authenticate,
  date,
  service,
  location,
  practitioner,
}) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const form = async () => {
    await page.getByLabel("Given name", { exact: true }).fill("Morgan");
    await page.getByLabel("Surname", { exact: true }).fill("Vale");
    await page
      .getByLabel("Email (optional)", { exact: true })
      .fill("family@example.invalid");
    await button("Review registration").click();
    await page
      .getByRole("heading", { name: "Review customer registration" })
      .waitFor();
  };
  const count = () =>
    Number(
      sql(
        `select count(*) from reserve_internal.customer_registrations where tenant_id='${first}'`,
      ),
    );
  const before = count();
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await page.goto(path(first, "booking"));
    await button("Register new customer").click();
    await form();
    await page
      .getByRole("listitem")
      .filter({ hasText: "Same name" })
      .first()
      .waitFor();
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "registration-" + name + ".png"),
      fullPage: true,
    });
    if (name === "desktop") {
      await button("Use this existing customer").first().click();
      await page.getByRole("heading", { name: "Choose a service" }).waitFor();
    }
    if (name === "tablet") await button("Cancel registration").click();
    assert.equal(count(), before);
  }
  const endpoint = "**/api/workspace/tenants/" + first + "/creation/register";
  let original;
  await page.route(
    endpoint,
    async (route) => {
      original = route.request().postDataJSON();
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm distinct customer registration").click();
  await button("Check registration receipt").waitFor();
  assert.equal(count(), before);
  const keys = await page.evaluate(() =>
    Object.entries(globalThis.localStorage)
      .filter(([k]) => k.startsWith("reserve.registration."))
      .map(([, v]) => Object.keys(JSON.parse(v)).sort()),
  );
  assert.deepEqual(keys, [["request_key", "review"]]);
  await page.reload();
  await button("Check registration receipt").click();
  await page
    .getByRole("heading", { name: "Re-enter the original registration" })
    .waitFor();
  await page.getByLabel("Given name", { exact: true }).fill("Wrong");
  await page.getByLabel("Surname", { exact: true }).fill("Person");
  await button("Review registration").click();
  await page
    .getByText(/details differ from the original reviewed registration/)
    .waitFor();
  assert.equal(count(), before);
  await form();
  await page.route(
    endpoint,
    async (route) => {
      assert.deepEqual(route.request().postDataJSON(), original);
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm distinct customer registration").click();
  await page.getByText(/Registration could not be verified/).waitFor();
  assert.equal(count(), before + 1);
  await authenticate(page, b);
  await page.goto(path(second, "booking"));
  await button("Register new customer").waitFor();
  assert.equal(await button("Check registration receipt").count(), 0);
  await authenticate(page, a);
  await page.goto(path(first, "booking"));
  await button("Check registration receipt").click();
  await page.getByRole("heading", { name: "Customer registered" }).waitFor();
  const customer = sql(
    `select customer_id from reserve_internal.customer_registrations where tenant_id='${first}' and request_key='${original.request_key}'`,
  );
  await page.getByText(customer, { exact: true }).waitFor();
  const visits = () =>
    sql(
      `select appointment_id from reserve_internal.booking_participants where tenant_id='${first}' and customer_id='${customer}'`,
    );
  assert.equal(visits(), "");
  await button("Continue to booking").click();
  for (const [t, id] of [
    ["services", service],
    ["locations", location],
    ["staff_members", practitioner],
  ]) {
    await button(
      sql(
        `select ${t === "staff_members" ? "coalesce(public_display_name,name)" : "name"} from reserve_internal.${t} where id='${id}'`,
      ),
    ).click();
  }
  await page.getByLabel("Practitioner’s local date").fill(date);
  await button("Find times").click();
  await page.getByLabel(/Available time/).selectOption({ index: 1 });
  await button("Review booking").click();
  await page.getByText(customer, { exact: true }).waitFor();
  await button("Confirm booking").click();
  await page.getByRole("heading", { name: "Appointment booked" }).waitFor();
  assert.equal(count(), before + 1);
  const appointment = visits();
  assert.ok(appointment);
  await page
    .getByRole("link", { name: "Open appointment", exact: true })
    .click();
  await page.getByText("Morgan", { exact: true }).waitFor();
  for (const surface of ["today", "calendar"]) {
    await page.goto(path(first, surface));
    await page
      .locator('main a[href*="' + appointment + '"]')
      .first()
      .waitFor();
  }
  console.log(
    "PASS registration on three viewports, deliberate existing selection, cancellation, lost request/response, opaque same-key recovery, identity switch, independent booking, authorized detail, Today and Calendar",
  );
}
