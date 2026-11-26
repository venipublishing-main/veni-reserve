import assert from "node:assert/strict";
import console from "node:console";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export async function confirmationBrowser({
  page,
  first,
  second,
  path,
  out,
  sql,
  setRole,
  member,
  a,
  b,
  call,
  authenticate,
}) {
  const button = (name) => page.getByRole("button", { name, exact: true }),
    mark = button("Mark confirmed"),
    check = button("Check confirmation receipt");
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(
    `insert into reserve_internal.operator_booking_gates(tenant_id) values('${first}'),('${second}') on conflict do nothing`,
  );
  const publicId = sql(
    `select id from reserve_internal.appointments where tenant_id='${second}' and booking_source='PUBLIC_BOOKING' and confirmation='PENDING' limit 1`,
  );
  const [id, another] = sql(
    `select id from reserve_internal.appointments where tenant_id='${first}' and confirmation='PENDING' order by start_ms limit 2`,
  ).split(/\r?\n/);
  assert.ok(publicId && id && another);
  const open = async (t, id) => {
    await page.goto(path(t, "appointments/" + id));
    await page.getByText("Recorded booking terms").waitFor();
  };
  const route = (t, id) =>
    "**/api/workspace/tenants/" + t + "/appointments/" + id + "/confirmation";
  const ref = (id) =>
    sql(
      `select booking_ref from reserve_internal.appointments where id='${id}'`,
    );
  const history = (id) =>
    Number(
      sql(
        `select count(*) from reserve_internal.appointment_mutation_receipts where appointment_id='${id}'`,
      ),
    );
  const rev = (id) =>
    Number(
      sql(
        `select revision from reserve_internal.appointments where id='${id}'`,
      ),
    );
  await open(first, id);
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await mark.focus();
    assert.ok(
      await mark.evaluate((e) => e === globalThis.document.activeElement),
    );
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "confirmation-" + name + ".png"),
      fullPage: true,
    });
  }
  // Lose only the reply. The Worker and PostgreSQL still run the first command.
  await page.route(
    route(first, id),
    async (r) => {
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await mark.press("Enter");
  await page.getByText(/outcome unverified/).waitFor();
  assert.equal(await button("Check in").count(), 0);
  assert.equal(history(id), 1);
  const committed = rev(id);
  txn(
    `update reserve_internal.appointments set status='CHECKED_IN',revision=revision+1 where id='${id}'`,
  );
  await page.reload();
  await check.waitFor();
  await check.click();
  await page
    .getByText("Confirmation receipt verified at revision " + committed + ".")
    .waitFor();
  await page
    .getByText("Revision " + (committed + 1) + " · Business operator")
    .waitFor();
  assert.equal(history(id), 1);
  assert.equal(await mark.count(), 0);
  for (const [surface, selector] of [
    ["today", ".agenda-list li"],
    ["calendar", ".cal-visit"],
  ]) {
    await page.goto(path(first, surface));
    const visit = page
      .locator(selector)
      .filter({ has: page.locator('a[href*="' + id + '"]') });
    await visit.waitFor();
    assert.match(await visit.innerText(), /Confirmed/i);
  }
  await page.setViewportSize({ width: 768, height: 1024 });
  await open(first, another);
  await mark.waitFor();
  // Abort before delivery. A read-only reconciliation sees no receipt.
  await page.route(route(first, another), (r) => r.abort("failed"), {
    times: 1,
  });
  await mark.click();
  await page.getByText(/outcome unverified/).waitFor();
  await check.click();
  await button("Retry original confirmation").waitFor();
  const original = await page.evaluate(() =>
    Object.keys(globalThis.localStorage).find((k) =>
      k.startsWith("reserve.confirmation."),
    ),
  );
  assert.ok(original);
  await button("Retry original confirmation").click();
  await page.getByText(/Confirmation receipt verified at/).waitFor();
  assert.equal(
    sql(
      `select request_key from reserve_internal.appointment_mutation_receipts where appointment_id='${another}'`,
    ),
    original.split(".").at(-1),
  );
  await page.setViewportSize({ width: 1280, height: 860 });
  const custom = randomUUID();
  txn(`insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${second}','CUSTOM','confirm_browser','Read appointment');
 insert into reserve.role_permissions values('${custom}','tenant.read'),('${custom}','appointments.read_all');
 delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${custom}')`);
  await open(second, publicId);
  assert.equal(await mark.count(), 0);
  assert.equal(await button("Check in").count(), 0);
  const endpoint =
    "tenants/" + second + "/appointments/" + publicId + "/confirmation";
  assert.equal(
    (
      await call(a, endpoint, "POST", {
        expected: rev(publicId),
        request_key: randomUUID(),
      })
    ).status,
    403,
  );
  setRole(2);
  await open(second, publicId);
  await mark.waitFor();
  const stale = rev(publicId);
  txn(
    `update reserve_internal.appointments set start_ms=start_ms+86400000,revision=revision+1,action_source='ADMIN',actor_user_id='${b.id}' where id='${publicId}'`,
  );
  await mark.click();
  await page.getByText(/could not be applied/).waitFor();
  await mark.waitFor();
  assert.equal(history(publicId), 0);
  assert.equal(rev(publicId), stale + 1);
  setRole(3);
  await open(second, publicId);
  let captured, release;
  const started = new Promise((resolve) => {
      captured = resolve;
    }),
    hold = new Promise((resolve) => {
      release = resolve;
    });
  await page.route(
    route(second, publicId),
    async (r) => {
      const response = await r.fetch();
      assert.equal(response.status(), 200);
      captured();
      await hold;
      await r.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await mark.click();
  await started;
  try {
    await open(first, id);
    assert.match(
      await page.locator(".detail-header").innerText(),
      new RegExp(ref(id)),
    );
    assert.equal(await check.count(), 0);
  } finally {
    release();
  }
  // Another signed-in subject on the same tab cannot see or recover this decision.
  await authenticate(page, b);
  await open(second, publicId);
  assert.equal(await check.count(), 0);
  await authenticate(page, a);
  await open(second, publicId);
  await check.waitFor();
  await check.click();
  await page.getByText(/receipt verified at/).waitFor();
  assert.equal(history(publicId), 1);
  // Restore the precise M6.5 browser journal format against a committed receipt.
  const prior = JSON.parse(
    sql(
      `select jsonb_build_object('expected',revision-1,'request_key',request_key) from reserve_internal.appointment_mutation_receipts where appointment_id='${publicId}' and operation='confirmation_changed'`,
    ),
  );
  await page.evaluate(
    ({ subject, tenant, booking, prior }) => {
      const key = [
        "reserve",
        "confirmation",
        subject,
        tenant,
        booking,
        prior.request_key,
      ].join(".");
      globalThis.localStorage.setItem(key, JSON.stringify(prior));
    },
    { subject: a.id, tenant: second, booking: publicId, prior },
  );
  await page.reload();
  await check.waitFor();
  assert.equal(await button("Check in").count(), 0);
  await check.click();
  await page
    .getByText(
      "Confirmation receipt verified at revision " + (prior.expected + 1) + ".",
    )
    .waitFor();
  assert.equal(history(publicId), 1);
  await page.goto(path(first));
  console.log(
    "PASS Edge/Chromium confirmation: desktop, tablet, mobile, operator and public origin, Today and Calendar refresh, stale revisions, delayed tenant and identity changes, lost replies and same-key recovery",
  );
}
