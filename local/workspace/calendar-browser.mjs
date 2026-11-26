import { prepareBrowserDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

export async function calendarBrowser({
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
}) {
  const calendar = (id) => path(id, "calendar");
  const visits = page.locator(".cal-visit");
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.goto(calendar(first));
  await visits.first().waitFor();
  assert.equal(await visits.count(), 10);
  for (const [name, width, height, view] of [
    ["desktop", 1280, 860, "Day"],
    ["tablet", 768, 1024, "Week"],
    ["mobile", 390, 844, "Agenda"],
  ]) {
    await page.setViewportSize({ width, height });
    await button(view).click();
    await visits.first().waitFor();
    assert.equal(await visits.count(), 10);
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await button("Refresh calendar").focus();
    assert.ok(
      await button("Refresh calendar").evaluate(
        (el) => el === globalThis.document.activeElement,
      ),
    );
    await page.screenshot({ path: join(out, "calendar-" + name + ".png") });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await page
    .getByLabel("Practitioner", { exact: true })
    .selectOption({ label: "Alex Vale" });
  await page.waitForFunction(
    () => globalThis.document.querySelectorAll(".cal-visit").length === 5,
  );
  assert.ok(
    (await visits.allInnerTexts()).every((t) => t.includes("Alex Vale")),
  );
  await page
    .getByLabel("Location", { exact: true })
    .selectOption({ label: "Oak Room" });
  await visits.first().waitFor();
  await button("Clear filters").click();
  await visits.first().waitFor();
  async function delayed(switchContext) {
    let started, release;
    const captured = new Promise((r) => {
        started = r;
      }),
      wait = new Promise((r) => {
        release = r;
      });
    await page.route(
      "**/api/workspace/tenants/" + first + "/calendar?*",
      async (route) => {
        const response = await route.fetch();
        started();
        await wait;
        await route.fulfill({ response }).catch(() => {});
      },
      { times: 1 },
    );
    await button("Refresh calendar").click();
    await captured;
    try {
      await switchContext();
    } finally {
      release();
    }
  }
  // A delayed first page may finish after a second, explicitly selected range.
  await delayed(async () => {
    await page.getByLabel("Date", { exact: true }).fill("2030-01-03");
    await page
      .getByText("No appointments for this range and selection.")
      .waitFor();
  });
  assert.equal(await visits.count(), 0);
  await button("Previous range").click();
  await page
    .getByText("No appointments for this range and selection.")
    .waitFor();
  await button("Next range").click();
  await page
    .getByText("No appointments for this range and selection.")
    .waitFor();
  await button("Today").click();
  await visits.first().waitFor();
  const signature =
    "public.reserve_calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text)";
  sql("revoke execute on function " + signature + " from authenticated");
  try {
    await button("Refresh calendar").click();
    await page
      .getByText("The calendar is unavailable. Refresh to try again.")
      .waitFor();
    assert.equal(await visits.count(), 0);
  } finally {
    sql("grant execute on function " + signature + " to authenticated");
  }
  await button("Refresh calendar").click();
  await visits.first().waitFor();
  await delayed(async () => {
    await page
      .getByRole("combobox", { name: "Business", exact: true })
      .selectOption(second);
    await page.waitForURL(path(second));
    await page.goto(calendar(second));
    await visits.first().waitFor();
  });
  assert.equal(await visits.count(), 4);
  const staff = sql(
    `select id from reserve_internal.staff_members where tenant_id='${second}' and name='Alex Vale'`,
  );
  const resource = "tenants/" + second + "/staff-link",
    key = await prepareBrowserDecision(call, b, resource, staff, a.id);
  const body = {
    staff,
    member_user: a.id,
    expected_link: null,
    revoke_link: false,
    creation_key: key,
  };
  assert.equal((await call(b, resource, "PUT", body)).status, 200);
  const readback =
    resource +
    "?staff=" +
    staff +
    "&member_user=" +
    a.id +
    "&creation_key=" +
    key;
  const receipt = await (await call(b, readback)).json();
  assert.ok(receipt.link);
  assert.equal((await call(a, readback)).status, 403);
  const refresh = async () => {
    await button("Refresh calendar").click();
    await visits.first().waitFor();
  };
  for (const [role, count] of [
    [2, 4],
    [4, 2],
  ]) {
    setRole(role);
    await refresh();
    assert.equal(await visits.count(), count);
  }
  const custom = randomUUID();
  sql(`begin isolation level serializable;
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${second}','CUSTOM','calendar_privacy','Calendar privacy');
    insert into reserve.role_permissions values('${custom}','tenant.read'),('${custom}','calendar.read_all'),('${custom}','appointments.read_own');
    delete from reserve.membership_roles where membership_id='${member}';
    insert into reserve.membership_roles values('${member}','${custom}');commit`);
  await refresh();
  assert.equal(await visits.count(), 2);
  assert.ok(
    (await visits.allInnerTexts()).every(
      (t) => t.includes("Alex Vale") && !t.includes("Robin"),
    ),
  );
  sql(
    `begin isolation level serializable;delete from reserve.role_permissions where role_id='${custom}' and permission_code='appointments.read_own';commit`,
  );
  await button("Refresh calendar").click();
  await page
    .getByText("Calendar access is restricted for this selection.")
    .waitFor();
  assert.equal(await visits.count(), 0);
  const cancel = {
    staff,
    member_user: a.id,
    expected_link: receipt.link,
    revoke_link: true,
  };
  assert.equal((await call(b, resource, "PUT", cancel)).status, 200);
  assert.deepEqual(await (await call(b, readback)).json(), { link: null });
  assert.equal((await call(b, resource, "PUT", cancel)).status, 409);
  setRole(3);
  await page.goto(path(first));
  console.log(
    "PASS Calendar desktop Day, tablet Week, mobile Agenda, filters, keyboard, delayed date and tenant changes, genuine dependency recovery",
  );
}
