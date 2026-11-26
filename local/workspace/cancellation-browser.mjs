import { seedAgenda } from "./agenda-fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { seedPublicVisit } from "./detail-browser.mjs";
import console from "node:console";

export const cancellationBrowser = (options) => terminalBrowser(options, false);
export async function noShowBrowser(options) {
  const previous = options.sql(
    "select pg_get_functiondef('reserve_internal.booking_evaluation_time()'::regprocedure)",
  );
  try {
    await terminalBrowser(options, true);
  } finally {
    options.sql(previous);
  }
}
async function terminalBrowser(
  {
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
  },
  noShow,
) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const operation = noShow ? "no-show" : "cancel";
  const actionName = noShow ? "Mark no-show" : "Cancel appointment";
  const cancel = button(actionName),
    confirm = button(noShow ? "Confirm no-show" : "Confirm cancellation"),
    reason = page.getByLabel("Cancellation reason"),
    lookup = button(
      noShow ? "Review no-show receipt" : "Review cancellation receipt",
    );
  const open = async (t, id) => {
    await page.goto(path(t, "appointments/" + id));
    await page.getByText("Recorded booking terms").waitFor();
  };
  const pick = (t) =>
    sql(
      `select id from reserve_internal.appointments where tenant_id='${t}' and status='SCHEDULED' order by start_ms,id limit 1`,
    );
  const clock = (ms) =>
    sql(
      "create or replace function reserve_internal.booking_evaluation_time() returns timestamptz language sql stable security invoker set search_path='' as $$select '" +
        new Date(ms).toISOString() +
        "'::timestamptz$$",
    );
  const today = Number(
    sql(
      "select extract(epoch from (((statement_timestamp() at time zone 'Africa/Johannesburg')::date+time '05:30') at time zone 'Africa/Johannesburg'))*1000",
    ),
  );
  let id;
  if (noShow) {
    const seed = seedAgenda(sql, first, a.id, today, 1);
    id = sql(
      `select id from reserve_internal.appointments where staff_id='${seed.staff}'`,
    );
    clock(today + 899999);
    await open(first, id);
    await page.getByText(/Mark no-show becomes available/).waitFor();
    assert.equal(await cancel.count(), 0);
    clock(today + 900000);
    await page.goto(path(first, "today"));
    await page
      .locator(".agenda-list li")
      .filter({ has: page.locator('a[href*="' + id + '"]') })
      .getByText("Potential no-show")
      .waitFor();
  } else id = pick(first);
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
    if (!noShow) {
      assert.equal(await reason.inputValue(), "");
      assert.ok(await confirm.isDisabled());
      await reason.selectOption("CUSTOMER_REQUEST");
      await reason.focus();
      await page.keyboard.press("Tab");
    } else {
      await button("Keep appointment").focus();
    }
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
      path: join(out, operation + "-" + name + ".png"),
      fullPage: false,
    });
    await button("Keep appointment").click();
    assert.equal(revision(id), reviewed);
  }
  const endpoint = "**/appointments/" + id + "/" + operation;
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
  if (!noShow) await reason.selectOption("BUSINESS_REQUEST");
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
  await button(
    noShow ? "Retry original no-show" : "Retry original cancellation",
  ).click();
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
      (noShow ? "No-show" : "Cancellation") +
        " receipt verified at revision " +
        (reviewed + 1) +
        ".",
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
    "Mark no-show",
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
    assert.match(await visit.innerText(), noShow ? /No-show/i : /Cancelled/i);
    assert.doesNotMatch(await visit.innerText(), /Potential no-show/i);
  }

  const role = randomUUID();
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const other = seedPublicVisit(txn, second, pick(second));
  if (noShow)
    clock(
      Number(
        sql(
          `select start_ms from reserve_internal.appointments where id='${other}'`,
        ),
      ) + 900000,
    );
  const required = noShow
      ? "appointments.update_all"
      : "appointments.cancel_all",
    otherCap = noShow ? "appointments.cancel_all" : "appointments.update_all";
  txn(`insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${second}','CUSTOM','${operation}','Cancellation desk');
    insert into reserve.role_permissions select '${role}',p from unnest(array['tenant.read','appointments.read_all','${required}']) p;
    delete from reserve.membership_roles where membership_id='${member}';
    insert into reserve.membership_roles values('${member}','${role}')`);
  await open(second, other);
  await page.getByText(/Public booking/).waitFor();
  await cancel.waitFor();
  assert.equal(
    await button(noShow ? "Cancel appointment" : "Check in").count(),
    0,
  );
  await page.route(
    "**/appointments/" + other + "/" + operation,
    async (r) => {
      input = r.request().postDataJSON();
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await cancel.click();
  if (!noShow) await reason.selectOption("OTHER");
  await confirm.click();
  await page.getByText(/outcome unverified/).waitFor();
  txn(
    `delete from reserve.role_permissions where role_id='${role}' and permission_code='${required}';insert into reserve.role_permissions values('${role}','${otherCap}')`,
  );
  await page.reload();
  await page
    .getByText(
      noShow
        ? /outstanding no-show decision/
        : /outstanding cancellation decision/,
    )
    .waitFor();
  for (const suffix of ["", "/receipt"])
    assert.equal(
      (
        await call(
          a,
          "tenants/" +
            second +
            "/appointments/" +
            other +
            "/" +
            operation +
            suffix,
          "POST",
          input,
        )
      ).status,
      403,
    );
  await open(second, pick(second));
  await button(noShow ? "Cancel appointment" : "Check in").waitFor();
  assert.equal(await cancel.count(), 0);
  setRole(2);
  await open(second, other);
  await lookup.click();
  await page
    .getByText(
      (noShow ? "No-show" : "Cancellation") +
        " receipt verified at revision " +
        (input.expected + 1) +
        ".",
    )
    .waitFor();
  setRole(3);
  await page.goto(path(first));
  console.log(
    (noShow ? "PASS no-show browser" : "PASS cancellation browser") +
      ": explicit reason and dismissal across three viewports, lost request and reply, identity, operation-specific recovery, operator and public visits, cancelled reads in Today and Calendar",
  );
}
