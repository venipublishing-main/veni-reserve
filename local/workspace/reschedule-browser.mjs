import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import console from "node:console";

export async function rescheduleBrowser({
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
  const key = sql(
    `select id from reserve_internal.appointments where tenant_id='${first}' and status='SCHEDULED' and (to_timestamp(start_ms/1000.0) at time zone 'Africa/Johannesburg')::date=(statement_timestamp() at time zone 'Africa/Johannesburg')::date order by start_ms,id limit 1`,
  );
  const row = () =>
    JSON.parse(
      sql(
        `select to_jsonb(a) from reserve_internal.appointments a where id='${key}'`,
      ),
    );
  const original = row(),
    { staff_id, location_id, service_id } = original;
  const startDay = sql(
    `select (to_timestamp(${original.start_ms}/1000.0) at time zone 'Africa/Johannesburg')::date`,
  );
  // Equip this synthetic operator visit with real catalogue relationships and a saved week.
  sql(`begin isolation level serializable;
    update reserve_internal.services set duration_minutes=${original.duration_minutes},price_minor_units=null,
      buffer_before_minutes=0,buffer_after_minutes=0,online_bookable=true,min_notice_minutes=0,max_advance_days=90 where id='${service_id}';
    update reserve_internal.staff_members set public_visible=true,online_bookable=true,status='ACTIVE' where id='${staff_id}';
    update reserve_internal.locations set status='ACTIVE' where id='${location_id}';
    insert into reserve_internal.eligibility_links(tenant_id,kind,staff_id,service_id,location_id,revision) values
      ('${first}','STAFF_SERVICE','${staff_id}','${service_id}',null,1),('${first}','STAFF_LOCATION','${staff_id}',null,'${location_id}',1),
      ('${first}','SERVICE_LOCATION',null,'${service_id}','${location_id}',1) on conflict do nothing;
    insert into reserve_internal.practitioner_schedule_revisions(tenant_id,staff_id,revision,week,timezone,actor_user_id,actor_membership_id)
      select '${first}','${staff_id}',coalesce(max(revision),0)+1,'${JSON.stringify(Array(7).fill([{ opens: 480, closes: 1080 }]))}','Africa/Johannesburg','${a.id}',
      (select id from reserve.memberships where tenant_id='${first}' and user_id='${a.id}') from reserve_internal.practitioner_schedule_revisions where tenant_id='${first}' and staff_id='${staff_id}';
    insert into reserve_internal.operator_booking_policies values('${first}','${staff_id}',15,false) on conflict do nothing;
    insert into reserve_internal.operator_booking_locations values('${first}','${location_id}',false,false) on conflict do nothing;
    insert into reserve_internal.operator_booking_services values('${first}','${location_id}','${service_id}',false) on conflict do nothing;commit`);
  const restore = ["booking_evaluation_time", "operator_commit_time"].map(
    (name) =>
      sql(
        `select pg_get_functiondef('reserve_internal.${name}()'::regprocedure)`,
      ),
  );
  for (const [clock, vol] of [
    ["booking_evaluation_time", "stable"],
    ["operator_commit_time", "volatile"],
  ]) {
    sql(
      `create or replace function reserve_internal.${clock}() returns timestamptz language sql ${vol} security invoker set search_path='' as $$select '${startDay}T02:00:00Z'::timestamptz$$`,
    );
  }
  const button = (name) => page.getByRole("button", { name, exact: true });
  const open = async () => {
    await page.goto(path(first, "appointments/" + key));
    await button("Reschedule appointment").waitFor();
  };
  const times = page.getByLabel("Available time", { exact: true });
  const review = async () => {
    await button("Reschedule appointment").click();
    await times.waitFor();
    const selected = Number(
      await times.locator("option").last().getAttribute("value"),
    );
    await times.selectOption(String(selected));
    await button("Review move").click();
    return selected;
  };
  try {
    await open();
    for (const [name, width, height] of [
      ["desktop", 1280, 860],
      ["tablet", 768, 1024],
      ["mobile", 390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await review();
      await button("Confirm reschedule").focus();
      assert.ok(
        await button("Confirm reschedule").evaluate((el) => {
          const r = el.getBoundingClientRect();
          return (
            el === globalThis.document.activeElement &&
            el.contains(
              globalThis.document.elementFromPoint(
                r.left + r.width / 2,
                r.top + r.height / 2,
              ),
            )
          );
        }),
      );
      assert.ok(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
      );
      await page
        .getByRole("group", { name: "Review appointment move" })
        .evaluate((group) => group.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: join(out, "reschedule-" + name + ".png") });
      await button("Return to appointment").click();
      assert.deepEqual(row(), original);
    }
    // A date change must retire the previous start before a fresh read completes.
    await button("Reschedule appointment").click();
    await times.waitFor();
    await times.selectOption({ index: 1 });
    await page.getByLabel(/Practitioner-local date/).fill("2099-11-01");
    await page
      .getByText("No alternative times are available on this date.")
      .waitFor();
    assert.equal(await button("Review move").count(), 0);
    await button("Return to appointment").click();
    const selected = await review(),
      endpoint = "**/appointments/" + key + "/reschedule";
    let input;
    await page.route(
      endpoint,
      async (r) => {
        input = r.request().postDataJSON();
        await r.abort("failed");
      },
      { times: 1 },
    );
    await button("Confirm reschedule").click();
    await page.getByText(/outcome unverified/).waitFor();
    assert.deepEqual(row(), original);
    await page.reload();
    await button("Review rescheduling receipt").click();
    await button("Retry original rescheduling").waitFor();
    await page.route(
      endpoint,
      async (r) => {
        assert.deepEqual(r.request().postDataJSON(), input);
        assert.equal((await r.fetch()).status(), 200);
        await r.abort("failed");
      },
      { times: 1 },
    );
    await button("Retry original rescheduling").click();
    await page.getByText(/outcome unverified/).waitFor();
    assert.equal(Number(row().start_ms), selected);
    await authenticate(page, b);
    await page.goto(path(second));
    assert.equal(await button("Review rescheduling receipt").count(), 0);
    await authenticate(page, a);
    await page.goto(path(first, "appointments/" + key));
    await button("Review rescheduling receipt").click();
    await page.getByText(/Rescheduling receipt verified at revision/).waitFor();
    assert.equal(row().revision, original.revision + 1);
    for (const [surface, selector] of [
      ["today", ".agenda-list li"],
      ["calendar", ".cal-visit"],
    ]) {
      await page.goto(path(first, surface));
      const visit = page
        .locator(selector)
        .filter({ has: page.locator('a[href*="' + key + '"]') });
      await visit.waitFor();
      const hhmm = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Johannesburg",
        hour: "2-digit",
        minute: "2-digit",
      }).format(selected);
      assert.ok(
        (await visit.innerText()).includes(hhmm),
        await visit.innerText(),
      );
    }
    const alternate = randomUUID();
    sql(`begin isolation level serializable;
      insert into reserve_internal.staff_members(id,tenant_id,name,status,revision,public_visible,online_bookable)
        values('${alternate}','${first}','Jordan Vale','ACTIVE',1,true,true);
      insert into reserve_internal.eligibility_links(tenant_id,kind,staff_id,service_id,location_id,revision)
        values('${first}','STAFF_SERVICE','${alternate}','${service_id}',null,1),('${first}','STAFF_LOCATION','${alternate}',null,'${location_id}',1);
      insert into reserve_internal.practitioner_schedule_revisions(tenant_id,staff_id,revision,week,timezone,actor_user_id,actor_membership_id)
        select tenant_id,'${alternate}',1,week,timezone,actor_user_id,actor_membership_id from reserve_internal.practitioner_schedule_revisions
        where tenant_id='${first}' and staff_id='${staff_id}' order by revision desc limit 1;
      insert into reserve_internal.operator_booking_policies values('${first}','${alternate}',15,false);commit`);
    await open();
    const roster = page.getByLabel("Practitioner", { exact: true });
    const chooseAlternate = async () => {
      await button("Reschedule appointment").click();
      await roster.waitFor();
      assert.equal(await roster.inputValue(), staff_id);
      await times.waitFor();
      await times.selectOption({ index: 1 });
      await roster.selectOption(alternate);
      await times
        .locator('option[value="' + selected + '"]')
        .waitFor({ state: "attached" });
      assert.equal(await times.inputValue(), "");
      await times.selectOption(String(selected));
      await button("Review move").click();
      await page.getByText(/Proposed practitioner/).waitFor();
    };
    const before = row();
    for (const [size, width, height] of [
      ["desktop", 1280, 860],
      ["tablet", 768, 1024],
      ["mobile", 390, 844],
    ]) {
      await page.setViewportSize({ width, height });
      await chooseAlternate();
      assert.equal(row().revision, before.revision);
      const group = page.getByRole("group", {
        name: "Review appointment move",
      });
      assert.ok((await group.innerText()).includes("Jordan Vale"));
      await group.evaluate((el) => el.scrollIntoView({ block: "start" }));
      assert.ok(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
      );
      await page.screenshot({
        path: join(out, "reassignment-" + size + ".png"),
      });
      if (size !== "mobile") await button("Return to appointment").click();
    }
    let reassignment;
    await page.route(
      endpoint,
      async (r) => {
        reassignment = r.request().postDataJSON();
        assert.equal(reassignment.move.practitioner, alternate);
        await r.abort("failed");
      },
      { times: 1 },
    );
    await button("Confirm reschedule").click();
    await page.getByText(/outcome unverified/).waitFor();
    assert.deepEqual(row(), before);
    await page.reload();
    await button("Review rescheduling receipt").click();
    await button("Retry original rescheduling").waitFor();
    await page.route(
      endpoint,
      async (r) => {
        assert.deepEqual(r.request().postDataJSON(), reassignment);
        assert.equal((await r.fetch()).status(), 200);
        await r.abort("failed");
      },
      { times: 1 },
    );
    await button("Retry original rescheduling").click();
    await page.getByText(/outcome unverified/).waitFor();
    assert.equal(row().staff_id, alternate);
    await authenticate(page, b);
    await page.goto(path(second));
    assert.equal(await button("Review rescheduling receipt").count(), 0);
    await authenticate(page, a);
    await page.goto(path(first, "appointments/" + key));
    await button("Review rescheduling receipt").click();
    await page.getByText(/Rescheduling receipt verified at revision/).waitFor();
    assert.equal(row().revision, before.revision + 1);
    for (const [surface, selector] of [
      ["today", ".agenda-list li"],
      ["calendar", ".cal-visit"],
    ]) {
      await page.goto(path(first, surface));
      const visit = page
        .locator(selector)
        .filter({ has: page.locator('a[href*="' + key + '"]') });
      await visit.waitFor();
      assert.ok(
        (await visit.innerText()).includes("Jordan Vale"),
        await visit.innerText(),
      );
    }
    console.log(
      "PASS desktop/tablet/mobile reassignment, stale selection discarded, same-time explicit confirmation, lost request/response, own journal and refreshed workspace",
    );
    if (sql("select to_regprocedure('public.reserve_commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean)') is not null")==="t"){
      const {creationBrowser}=await import("./creation-browser.mjs");
      await creationBrowser({page,sql,first,second,path,out,a,b,authenticate,date:startDay,service:service_id,location:location_id,practitioner:alternate});
      if(sql("select to_regprocedure('public.reserve_register_customer(uuid,uuid,jsonb,text)') is not null")==="t"){
        const {registrationBrowser}=await import("./registration-browser.mjs");
        await registrationBrowser({page,sql,first,second,path,out,a,b,authenticate,date:startDay,service:service_id,location:location_id,practitioner:alternate});
        if(sql("select to_regprocedure('public.reserve_correct_contacts(uuid,uuid,integer,uuid,jsonb,text)') is not null")==="t"){
          const {contactBrowser}=await import("./contact-browser.mjs");
          await contactBrowser({page,sql,first,second,path,out,a,b,authenticate});
        }
      }
    }
    await page.goto(path(first));
    console.log(
      "PASS responsive reschedule review, selection, dismissal, lost request and response, exact retry, subject switch, moved Today and Calendar",
    );
  } finally {
    for (const definition of restore) sql(definition);
  }
}
