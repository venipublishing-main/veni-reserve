import assert from "node:assert/strict";
import { join } from "node:path";
import console from "node:console";
export async function contactBrowser({
  page,
  sql,
  first,
  second,
  path,
  out,
  a,
  b,
  authenticate,
}) {
  const customer = sql(
    `select customer_id from reserve_internal.customer_registrations where tenant_id='${first}' order by registered_at desc limit 1`,
  );
  const button = (name) => page.getByRole("button", { name, exact: true });
  const profile = () =>
    sql(
      `select jsonb_build_array(email,telephone,revision) from reserve_internal.customer_profiles where customer_id='${customer}'`,
    );
  const initial = JSON.parse(profile()),
    email = "changed@example.invalid",
    telephone = "+27820001111";
  async function open() {
    await page.goto(path(first, "clients"));
    await page
      .getByLabel("Full name, email, phone or customer ID")
      .fill(customer);
    await button("Find customer").click();
    await page.getByRole("button", { name: /Morgan Vale/ }).click();
    await button("Edit contact details").click();
  }
  async function propose(mail = email) {
    await page.getByLabel("Email", { exact: true }).fill(mail);
    await page.getByLabel("Telephone", { exact: true }).fill(telephone);
    await button("Review changes").click();
  }
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await open();
    await propose();
    await page
      .getByRole("heading", { name: "Review contact correction" })
      .waitFor();
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "contacts-" + name + ".png"),
      fullPage: true,
    });
    if (name !== "mobile") {
      await button("Discard changes").click();
      assert.deepEqual(JSON.parse(profile()), initial);
    }
  }
  const endpoint = "**/api/workspace/tenants/" + first + "/contacts/commit";
  let original;
  await page.route(
    endpoint,
    async (route) => {
      original = route.request().postDataJSON();
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm contact correction").click();
  await button("Check correction receipt").waitFor();
  assert.deepEqual(JSON.parse(profile()), initial);
  const journal = await page.evaluate(() =>
    Object.entries(globalThis.localStorage)
      .filter(([k]) => k.startsWith("reserve.contacts."))
      .map(([, v]) => Object.keys(JSON.parse(v)).sort()),
  );
  assert.deepEqual(journal, [
    ["customer", "expected", "request_key", "review"],
  ]);
  await page.reload();
  await button("Check correction receipt").click();
  await propose("wrong@example.invalid");
  await page
    .getByText(/details differ from the original reviewed correction/)
    .waitFor();
  await propose();
  await page.route(
    endpoint,
    async (route) => {
      assert.deepEqual(route.request().postDataJSON(), original);
      const r = await route.fetch();
      assert.equal(r.status(), 200);
      await route.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm contact correction").click();
  await button("Check correction receipt").waitFor();
  await page.getByRole("button", { name: "Check correction receipt", disabled: false }).waitFor();
  assert.deepEqual(JSON.parse(profile()), [email, telephone, initial[2] + 1]);
  await authenticate(page, b);
  await page.goto(path(second, "clients"));
  await button("Find customer").waitFor();
  assert.equal(await button("Check correction receipt").count(), 0);
  await authenticate(page, a);
  await page.goto(path(first, "clients"));
  await button("Check correction receipt").click();
  await page
    .getByText("Correction recorded at revision " + (initial[2] + 1) + ".")
    .waitFor();
  await page.getByText(telephone, { exact: true }).waitFor();
  // Keep one reviewed correction open while a second genuine Worker request wins.
  await button("Edit contact details").click();
  await page.getByLabel("Remove email").check();
  await button("Review changes").click();
  const status = await page.evaluate(
    async ({ first, subject, customer, expected, email }) => {
      const post = (op, body) =>
        globalThis.fetch("/api/workspace/tenants/" + first + "/contacts/" + op, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Reserve-Subject": subject,
          },
          body: JSON.stringify(body),
        });
      const d = {
          customer,
          expected,
          request_key: globalThis.crypto.randomUUID(),
          contacts: { email, telephone: null },
        },
        r = await post("review", d);
      if (!r.ok) return r.status;
      return (await post("commit", { ...d, review: (await r.json()).review }))
        .status;
    },
    { first, subject: a.id, customer, expected: initial[2] + 1, email },
  );
  assert.equal(status, 200);
  await button("Confirm contact correction").click();
  await page.getByText(/Another correction changed this profile/).waitFor();
  assert.deepEqual(JSON.parse(profile()), [email, null, initial[2] + 2]);
  await button("New appointment").click();
  await button("Book for Morgan Vale").click();
  await page.getByRole("heading", { name: "Choose a service" }).waitFor();
  console.log(
    "PASS Customer management desktop/tablet/mobile before-after review, discard, lost request/response, exact re-entry, subject switch, historical receipt, conflicting revision refresh and authorized booking entry",
  );
}
