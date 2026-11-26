import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { join } from "node:path";

export async function completionBrowser({
  page,
  first,
  second,
  path,
  out,
  sql,
  call,
  setRole,
  a,
  b,
  authenticate,
}) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const complete = button("Complete service"),
    confirm = button("Confirm completion"),
    lookup = button("Review completion receipt");
  const open = async (t, id) => {
    await page.goto(path(t, "appointments/" + id));
    await page.getByText("Recorded booking terms").waitFor();
  };
  const revision = (id) =>
    Number(
      sql(
        `select revision from reserve_internal.appointments where id='${id}'`,
      ),
    );
  const id = sql(
      `select id from reserve_internal.appointments where tenant_id='${first}' and status='IN_PROGRESS' order by start_ms,id limit 1`,
    ),
    reviewed = revision(id);
  await open(first, id);
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await complete.focus();
    await complete.press("Enter");
    await confirm.focus();
    assert.ok(
      await confirm.evaluate((el) => globalThis.document.activeElement === el),
    );
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "complete-service-" + name + ".png"),
      fullPage: true,
    });
    await button("Keep in progress").click();
    assert.equal(revision(id), reviewed);
  }
  const endpoint = "**/appointments/" + id + "/complete-service";
  await page.route(endpoint, (r) => r.abort("failed"), { times: 1 });
  await complete.click();
  await confirm.click();
  await page.getByText(/outcome unverified/).waitFor();
  await page.reload();
  await lookup.click();
  const retry = button("Retry original service completion");
  await retry.waitFor();
  assert.equal(await complete.count(), 0);
  assert.equal(revision(id), reviewed);
  const key = await page.evaluate(() =>
    Object.keys(globalThis.localStorage).find((k) =>
      k.startsWith("reserve.complete-service."),
    ),
  );
  await page.route(
    endpoint,
    async (r) => {
      assert.equal(
        r.request().postDataJSON().request_key,
        key.split(".").at(-1),
      );
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await retry.click();
  await page.getByText(/outcome unverified/).waitFor();
  assert.equal(revision(id), reviewed + 1);
  await authenticate(page, b);
  await page.goto(path(second));
  assert.equal(await lookup.count(), 0);
  await authenticate(page, a);
  await open(first, id);
  await lookup.click();
  await page
    .getByText(
      "Service completion receipt verified at revision " + (reviewed + 1) + ".",
    )
    .waitFor();
  await page
    .getByText("Revision " + (reviewed + 1) + " · Business operator")
    .waitFor();
  for (const label of [
    "Mark confirmed",
    "Check in",
    "Start service",
    "Complete service",
  ])
    assert.equal(await button(label).count(), 0);
  for (const [surface, selector] of [
    ["today", ".agenda-list li"],
    ["calendar", ".cal-visit"],
  ]) {
    await page.goto(path(first, surface));
    const visit = page
      .locator(selector)
      .filter({ has: page.locator('a[href*="' + id + '"]') });
    await visit.waitFor();
    assert.match(await visit.innerText(), /Completed/i);
  }
  const competing = sql(
    `select id from reserve_internal.appointments where tenant_id='${first}' and status='IN_PROGRESS' order by id limit 1`,
  );
  sql(
    `begin isolation level serializable;update reserve_internal.appointments set confirmation='PENDING',revision=revision+1 where id='${competing}' and confirmation<>'PENDING';commit`,
  );
  await open(first, competing);
  const previous = revision(competing);
  await complete.click();
  const elsewhere = await call(
    a,
    "tenants/" + first + "/appointments/" + competing + "/confirmation",
    "POST",
    { expected: previous, request_key: randomUUID() },
  );
  assert.equal(elsewhere.status, 200);
  await confirm.click();
  await page
    .getByText(/could not be applied to the reviewed revision/)
    .waitFor();
  await page
    .getByText("Revision " + (previous + 1) + " · Business operator")
    .waitFor();
  await complete.click();
  await confirm.click();
  await page
    .getByText("Service completed at revision " + (previous + 2) + ".")
    .waitFor();
  const publicId = sql(
    `select id from reserve_internal.appointments where tenant_id='${second}' and status='IN_PROGRESS' and booking_source='PUBLIC_BOOKING' limit 1`,
  );
  await open(second, publicId);
  let input;
  await page.route(
    "**/appointments/" + publicId + "/complete-service",
    async (r) => {
      input = r.request().postDataJSON();
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await complete.click();
  await confirm.click();
  await page.getByText(/outcome unverified/).waitFor();
  setRole(4);
  for (const suffix of ["", "/receipt"])
    assert.equal(
      (
        await call(
          a,
          "tenants/" +
            second +
            "/appointments/" +
            publicId +
            "/complete-service" +
            suffix,
          "POST",
          input,
        )
      ).status,
      403,
    );
  setRole(2);
  await page.reload();
  await lookup.click();
  await page
    .getByText(
      "Service completion receipt verified at revision " +
        (input.expected + 1) +
        ".",
    )
    .waitFor();
  setRole(3);
  await page.goto(path(first));
  console.log(
    "PASS completion browser: explicit review and cancellation, three viewports, original-key retry, lost response, identity and role withdrawal, terminal controls and refreshed Today/Calendar",
  );
}
