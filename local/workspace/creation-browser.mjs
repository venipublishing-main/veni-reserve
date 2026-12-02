import process from "node:process";
import { performance } from "node:perf_hooks";
import { delayCommit } from "./budget-proxy.mjs";
import { admissionBrowser } from "./booking-admission-browser.mjs";
import { captureBrowser } from "./capture-browser.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { join } from "node:path";

export async function creationBrowser({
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
  const customer = randomUUID();
  sql(`begin;insert into reserve_internal.customers values('${customer}','${first}');
    insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${first}','${customer}','Morgan','Vale');commit`);
  const count = () =>
    Number(
      sql(
        `select count(*) from reserve_internal.booking_participants where tenant_id='${first}' and customer_id='${customer}'`,
      ),
    );
  const button = (name) => page.getByRole("button", { name, exact: true });
  const review = async (surface, assisted) => {
    await page.goto(path(first, surface));
    await page
      .getByRole("main")
      .getByRole("link", { name: "New appointment", exact: true })
      .click();
    await page
      .getByLabel("Full name, email, phone or customer ID")
      .fill(customer);
    await button("Find customer").click();
    await page.getByRole("button", { name: /Morgan Vale/ }).click();
    for (const [t, id] of [
      ["services", service],
      ["locations", location],
      ["staff_members", practitioner],
    ]) {
      const label = sql(
        `select ${t === "staff_members" ? "coalesce(public_display_name,name)" : "name"} from reserve_internal.${t} where id='${id}'`,
      );
      await button(label).click();
    }
    await page.getByLabel("Practitioner’s local date").fill(date);
    await button("Find times").click();
    await page.getByLabel(/Available time/).selectOption({ index: 1 });
    await button("Review booking").click();
    if (assisted) await assisted();
    await page.getByRole("heading", { name: "Review appointment" }).waitFor();
  };
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await review(name === "tablet" ? "calendar" : "today");
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, "creation-" + name + ".png"),
      fullPage: true,
    });
    if (name !== "mobile") {
      await page.getByRole("link", { name: "Exit booking" }).click();
      assert.equal(count(), 0);
    }
  }
  const endpoint = "**/api/workspace/tenants/" + first + "/creation/commit";
  let sent;
  await page.route(
    endpoint,
    async (r) => {
      sent = r.request().postDataJSON();
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button("Confirm booking").click();
  await button("Check booking receipt").waitFor();
  await page.reload();
  await button("Check booking receipt").click();
  await button("Retry exact booking").waitFor();
  assert.equal(count(), 0);
  await page.route(
    endpoint,
    async (r) => {
      assert.deepEqual(r.request().postDataJSON(), sent);
      const response = await r.fetch();
      assert.equal(response.status(), 200, await response.text());
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button("Retry exact booking").click();
  await page
    .getByText("Booking outcome is unconfirmed.", { exact: false })
    .waitFor();
  assert.equal(count(), 1);
  await authenticate(page, b);
  await page.goto(path(second, "booking"));
  assert.equal(await button("Check booking receipt").count(), 0);
  await authenticate(page, a);
  await page.goto(path(first, "booking"));
  await button("Check booking receipt").click();
  await page.getByRole("heading", { name: "Appointment booked" }).waitFor();
  const booking = sql(
    `select appointment_id from reserve_internal.booking_participants where tenant_id='${first}' and customer_id='${customer}'`,
  );
  await page
    .getByRole("link", { name: "Open appointment", exact: true })
    .click();
  await page.waitForURL(path(first, "appointments/" + booking));
  for (const surface of ["today", "calendar"]) {
    await page.goto(path(first, surface));
    await page
      .locator('main a[href*="/appointments/' + booking + '"]')
      .first()
      .waitFor();
  }
  const question = randomUUID(),
    policy = randomUUID();
  sql(`begin;insert into reserve_internal.booking_form_settings values('${first}',false,'email') on conflict(tenant_id) do update set destination_kind='email';
    insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${first}','${question}','question',true),('${first}','${policy}','policy',true);
    insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,service_id,kind,wording,required)
    values('${first}','${question}',1,'question','${service}','short_text','Arrival instruction',true),
    ('${first}','${policy}',1,'policy','${service}','booking_terms','Read the booking terms',true);
    update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${first}' and id in ('${question}','${policy}');
    insert into reserve_internal.assisted_capture_policy values('${first}','booking_terms','telephone');commit`);
  const fill = async () => {
    await page.getByLabel("Capture channel").selectOption("telephone");
    await page
      .getByLabel("Booking email address")
      .fill("arrival@example.invalid");
    await page.getByLabel(/Arrival instruction/).fill("Use the north door");
    const choice = page.getByLabel(/Read the booking terms/);
    assert.equal(await choice.inputValue(), "");
    await choice.selectOption("true");
  };
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await review("calendar", async () => {
      await fill();
      await page.screenshot({
        path: join(out, "assisted-" + name + ".png"),
        fullPage: true,
      });
      assert.ok(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
      );
      await button("Review appointment").click();
    });
    await page.getByText("Use the north door", { exact: true }).waitFor();
    if (name !== "mobile")
      await page.getByRole("link", { name: "Exit booking" }).click();
  }
  const budget=process.argv.includes("--budget");
  const pre=budget?delayCommit("before"):null;
  if(!budget) await page.route(endpoint, (r) => r.abort("failed"), { times: 1 });
  const beforeResponse=budget?page.waitForResponse(r=>r.url().endsWith("/creation/commit")):null;
  await button("Confirm booking").click();
  await button("Check booking receipt").waitFor();
  if(pre){
    assert.equal((await beforeResponse).status(),503);
    assert.ok(performance.now()-pre.started>=4800 && performance.now()-pre.started<8200,"actual before-commit deadline");
    assert.equal(count(),1);
  }
  const journal = await page.evaluate(() =>
    JSON.stringify(globalThis.localStorage),
  );
  for (const secret of [
    "arrival@example.invalid",
    "Use the north door",
    "telephone",
    question,
    policy,
  ])
    assert.ok(!journal.includes(secret));
  await page.reload();
  await button("Check booking receipt").click();
  await fill();
  const post=budget?delayCommit("after"):null;
  if(!budget) await page.route(
    endpoint,
    async (r) => {
      const response = await r.fetch();
      assert.equal(response.status(), 200, await response.text());
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button("Retry exact booking").click();
  await page
    .getByText("Booking outcome is unconfirmed.", { exact: false })
    .waitFor();
  if(post){
    assert.ok(post.committed);
    assert.equal(post.key,pre.key);
    assert.ok(performance.now()-post.started>=4800 && performance.now()-post.started<8200,"actual lost-response deadline");
    assert.equal(count(),2);
    console.log("PASS five-second workspace transport before commit and after durable commit, original key retained");
  }
  await authenticate(page, b);
  await page.goto(path(second, "booking"));
  assert.equal(await button("Check booking receipt").count(), 0);
  await authenticate(page, a);
  await page.goto(path(first, "booking"));
  await button("Check booking receipt").click();
  await page.getByRole("heading", { name: "Appointment booked" }).waitFor();
  assert.equal(count(), 2);
  sql(
    `update reserve_internal.booking_form_items set archived=true where tenant_id='${first}' and id in ('${question}','${policy}')`,
  );
  console.log(
    "PASS responsive assisted capture, exact re-entry after reload, lost response and subject isolation",
  );
  if (sql("select to_regprocedure('public.reserve_capture_configuration(uuid)') is not null")==="t")
    await captureBrowser({page,first,second,path,out,a,b,authenticate});
  if (sql("select to_regprocedure('public.reserve_admission_configuration(uuid,uuid)') is not null")==="t")
    await admissionBrowser({page,first,second,path,out,a,b,authenticate});
  await page.goto(path(first));
  console.log(
    "PASS responsive operator creation, dismissal, exact lost request/response recovery, account switching, real detail, Today and Calendar",
  );
}
