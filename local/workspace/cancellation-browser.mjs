import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { seedPublicVisit } from "./detail-browser.mjs";
import console from "node:console";

export async function cancellationBrowser({
  page,
  sql,
  first,
  second,
  path,
  out,
  setRole,
  member,
  a,
  b,
  call,
  authenticate,
}) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const cancel = button("Cancel appointment"),
    confirm = button("Confirm cancellation"),
    reason = page.getByLabel("Cancellation reason"),
    lookup = button("Review cancellation receipt");
  const open = async (t, id) => {
    await page.goto(path(t, "appointments/" + id));
    await page.getByText("Recorded booking terms").waitFor();
  };
  const pick = (t) =>
    sql(
      `select id from reserve_internal.appointments where tenant_id='${t}' and status='SCHEDULED' order by start_ms,id limit 1`,
    );
  const id = pick(first);
  const revision = (id) =>
    Number(
      sql(
        `select revision from reserve_internal.appointments where id='${id}'`,
      ),
    );
  const reviewed = revision(id);
  await open(first, id);
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await cancel.focus();
    await cancel.press("Enter");
    assert.equal(await reason.inputValue(), "");
    assert.ok(await confirm.isDisabled());
    await reason.selectOption("CUSTOMER_REQUEST");
    await reason.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    assert.ok(
      await confirm.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el.contains(
          globalThis.document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2,
          ),
        );
      }),
      "Keyboard focus must be visible above the mobile navigation",
    );
    assert.ok(
      await confirm.evaluate((el) => el === globalThis.document.activeElement),
    );
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "cancel-" + name + ".png"),
      fullPage: false,
    });
    await button("Keep appointment").click();
    assert.equal(revision(id), reviewed);
  }
  const endpoint = "**/appointments/" + id + "/cancel";
  let input;
  await page.route(
    endpoint,
    async (r) => {
      input = r.request().postDataJSON();
      await r.abort("failed");
    },
    { times: 1 },
  );
  await cancel.click();
  await reason.selectOption("BUSINESS_REQUEST");
  await confirm.click();
  await page.getByText(/outcome unverified/).waitFor();
  await page.reload();
  await lookup.click();
  await page.route(
    endpoint,
    async (r) => {
      assert.deepEqual(r.request().postDataJSON(), input);
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button("Retry original cancellation").click();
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
      "Cancellation receipt verified at revision " + (reviewed + 1) + ".",
    )
    .waitFor();
  await page
    .getByText("Revision " + (reviewed + 1) + " · Business operator")
    .waitFor();
  for (const name of [
    "Mark confirmed",
    "Check in",
    "Start service",
    "Complete service",
    "Cancel appointment",
  ])
    assert.equal(await button(name).count(), 0);
  for (const [surface, selector] of [
    ["today", ".agenda-list li"],
    ["calendar", ".cal-visit"],
  ]) {
    await page.goto(path(first, surface));
    const visit = page
      .locator(selector)
      .filter({ has: page.locator('a[href*="' + id + '"]') });
    await visit.waitFor();
    assert.match(await visit.innerText(), /Cancelled/i);
  }

  const role = randomUUID();
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const other = seedPublicVisit(txn, second, pick(second));
  txn(`insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${second}','CUSTOM','cancellation','Cancellation desk');
    insert into reserve.role_permissions select '${role}',p from unnest(array['tenant.read','appointments.read_all','appointments.cancel_all']) p;
    delete from reserve.membership_roles where membership_id='${member}';
    insert into reserve.membership_roles values('${member}','${role}')`);
  await open(second, other);
  await page.getByText(/Public booking/).waitFor();
  await cancel.waitFor();
  assert.equal(await button("Check in").count(), 0);
  await page.route(
    "**/appointments/" + other + "/cancel",
    async (r) => {
      input = r.request().postDataJSON();
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await cancel.click();
  await reason.selectOption("OTHER");
  await confirm.click();
  await page.getByText(/outcome unverified/).waitFor();
  txn(
    `delete from reserve.role_permissions where role_id='${role}' and permission_code='appointments.cancel_all';insert into reserve.role_permissions values('${role}','appointments.update_all')`,
  );
  await page.reload();
  await page.getByText(/outstanding cancellation decision/).waitFor();
  for (const suffix of ["", "/receipt"])
    assert.equal(
      (
        await call(
          a,
          "tenants/" + second + "/appointments/" + other + "/cancel" + suffix,
          "POST",
          input,
        )
      ).status,
      403,
    );
  await open(second, pick(second));
  await button("Check in").waitFor();
  assert.equal(await cancel.count(), 0);
  setRole(2);
  await open(second, other);
  await lookup.click();
  await page
    .getByText(
      "Cancellation receipt verified at revision " + (input.expected + 1) + ".",
    )
    .waitFor();
  setRole(3);
  await page.goto(path(first));
  console.log(
    "PASS cancellation browser: explicit reason and dismissal across three viewports, lost request and reply, identity, operation-specific recovery, operator and public visits, cancelled reads in Today and Calendar",
  );
}
