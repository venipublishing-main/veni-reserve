import { prepareBrowserDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { join } from "node:path";
import { seedAgenda } from "./agenda-fixture.mjs";

export async function agendaBrowser({
  page,
  b,
  call,
  setRole,
  sql,
  a,
  first,
  second,
  path,
  out,
}) {
  const start = Number(
    sql(
      "select extract(epoch from (((statement_timestamp() at time zone 'Africa/Johannesburg')::date+time '08:30') at time zone 'Africa/Johannesburg'))*1000",
    ),
  );
  seedAgenda(sql, first, a.id, start, 5);
  // Keep the second tenant empty to make any late first-tenant rows observable.
  sql(
    `begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='${second}';commit`,
  );
  sql(`begin isolation level serializable;
    update reserve_internal.appointments set status='CHECKED_IN',revision=2 where tenant_id='${first}' and start_ms=${start};
    update reserve_internal.appointments set status='IN_PROGRESS',revision=3 where tenant_id='${first}' and start_ms=${start} and staff_name='Alex Vale';
    commit`);
  const route = path(first, "today");
  await page.goto(route);
  const list = page.locator(".agenda-list li");
  await list.first().waitFor();
  assert.equal(await list.count(), 10);
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.getByRole("button", { name: "Refresh agenda" }).focus();
    assert.ok(
      await page
        .getByRole("button", { name: "Refresh agenda" })
        .evaluate((el) => el === globalThis.document.activeElement),
    );
    await page.screenshot({ path: join(out, "today-" + name + ".png") });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await page
    .getByLabel("Location", { exact: true })
    .selectOption({ label: "Oak Room" });
  await page.waitForFunction(
    () => globalThis.document.querySelectorAll(".agenda-list li").length === 5,
  );
  assert.ok((await list.allInnerTexts()).every((t) => t.includes("Alex Vale")));
  await page.getByLabel("Location", { exact: true }).selectOption("");
  await page.getByRole("button", { name: "Needs attention" }).click();
  await page.getByRole("heading", { name: "Needs attention" }).waitFor();
  await page.getByRole("button", { name: "Upcoming", exact: true }).click();
  await page.getByRole("heading", { name: "Upcoming" }).waitFor();
  const endpoint = "**/api/workspace/tenants/" + first + "/agenda?*";
  // A genuine missing database dependency surfaces as unavailable, and refresh recovers.
  const signature =
    "public.reserve_today_agenda(uuid,date,uuid,text,bigint,uuid)";
  sql("revoke execute on function " + signature + " from authenticated");
  try {
    await page
      .getByRole("button", { name: "Daily agenda", exact: true })
      .click();
    await page
      .getByText("The agenda is unavailable. Refresh to try again.")
      .waitFor();
    assert.equal(await list.count(), 0);
  } finally {
    sql("grant execute on function " + signature + " to authenticated");
  }
  await page.getByRole("button", { name: "Refresh agenda" }).click();
  await list.first().waitFor();
  let release, started;
  const pending = new Promise((r) => {
      release = r;
    }),
    captured = new Promise((r) => {
      started = r;
    });
  await page.route(
    endpoint,
    async (route) => {
      const response = await route.fetch();
      started();
      await pending;
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refresh agenda" }).click();
  await captured;
  await page.getByText("Loading agenda…").waitFor();
  try {
    await page
      .getByRole("combobox", { name: "Business", exact: true })
      .selectOption(second);
    await page.waitForURL(path(second));
    await page.goto(path(second, "today"));
    await page
      .getByText("No appointments for this day and location.")
      .waitFor();
  } finally {
    release();
  }
  assert.equal(await list.count(), 0);
  const secondAgenda = seedAgenda(sql, second, b.id, start, 2);
  setRole(4);
  await page.goto(path(second, "today"));
  const restricted = page.getByText(/Agenda access is restricted/);
  await restricted.waitFor();
  const assignment = {
    staff: secondAgenda.staff,
    member_user: a.id,
    revoke_link: false,
    expected_link: null,
  };
  const resource = "tenants/" + second + "/staff-link";
  const keyed = { ...assignment, creation_key: randomUUID() };
  assert.equal((await call(b, resource, "PUT", assignment)).status, 422);
  assert.equal((await call(a, resource, "PUT", keyed)).status, 403);
  keyed.creation_key = await prepareBrowserDecision(
    call,
    b,
    resource,
    keyed.staff,
    keyed.member_user,
  );
  const created = await call(b, resource, "PUT", keyed);
  assert.equal(created.status, 200);
  const { link } = await created.json();
  await page.getByRole("button", { name: "Refresh agenda" }).click();
  await list.first().waitFor();
  assert.equal(await list.count(), 2);
  assert.ok(
    (await list.allInnerTexts()).every(
      (text) => text.includes("Alex Vale") && text.includes("Robin"),
    ),
  );
  assert.equal(
    (
      await call(b, resource, "PUT", {
        ...assignment,
        revoke_link: true,
        expected_link: link,
      })
    ).status,
    200,
  );
  await page.getByRole("button", { name: "Refresh agenda" }).click();
  await restricted.waitFor();
  assert.equal(await list.count(), 0);
  setRole(3);
  console.log(
    "PASS practitioner document after denied self-assignment, verified manager grant and revocation",
  );
  await page.goto(path(first));
  console.log(
    "PASS Today desktop/tablet/mobile, keyboard, location, attention, upcoming, dependency recovery and delayed tenant switch",
  );
}
