import { prepareBrowserDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { URL } from "node:url";

export async function detailBrowser({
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
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const button = (name) => page.getByRole("button", { name, exact: true });
  const detail = page.locator(".ws-detail"),
    ready = () => detail.getByText("Recorded booking terms").waitFor();
  const open = (tenant, id) => page.goto(path(tenant, "appointments/" + id));
  const refresh = () => button("Refresh appointment").click();
  const absent = () =>
    detail.getByText("Appointment unavailable for this selection.").waitFor();
  const t = second;
  await page.goto(path(first, "today"));
  const today = page.locator(".agenda-list strong a").first();
  await today.focus();
  await today.press("Enter");
  await ready();
  const ownerURL = page.url(),
    ownerId = new URL(ownerURL).pathname.split("/").at(-1);
  assert.equal(new URL(ownerURL).search, "?from=today");
  const reference = await detail
    .locator(".detail-header p")
    .first()
    .textContent();
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await button("Refresh appointment").focus();
    assert.ok(
      await button("Refresh appointment").evaluate(
        (e) => e === globalThis.document.activeElement,
      ),
    );
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await detail.scrollIntoViewIfNeeded();
    await page.screenshot({
      path: join(out, "detail-" + name + ".png"),
      fullPage: true,
    });
  }
  await page.setViewportSize({ width: 1280, height: 860 });
  await page.reload();
  await ready();
  assert.equal(
    await detail.locator(".detail-header p").first().textContent(),
    reference,
  );
  await button("Return to Today").click();
  await today.waitFor();
  await page.goto(path(first, "calendar"));
  for (const view of ["Day", "Week", "Agenda"]) {
    await button(view).click();
    const visits = page.locator(".cal-visit");
    if (view === "Week")
      await page
        .getByLabel("Practitioner", { exact: true })
        .selectOption({ label: "Alex Vale" });
    if (view === "Week")
      await page.waitForFunction(
        () => globalThis.document.querySelectorAll(".cal-visit").length === 5,
      );
    await visits.first().locator("a").click();
    await ready();
    assert.equal(new URL(page.url()).searchParams.get("view"), view);
    await button("Return to Calendar").click();
    await visits.first().waitFor();
    assert.equal(await button(view).getAttribute("aria-pressed"), "true");
    if (view === "Week")
      assert.equal(
        await page
          .getByLabel("Practitioner", { exact: true })
          .locator("option:checked")
          .innerText(),
        "Alex Vale",
      );
  }
  const signature =
    "public.reserve_appointment_detail(uuid,uuid,integer,integer)";
  await page.goto(ownerURL);
  await ready();
  sql("revoke execute on function " + signature + " from authenticated");
  try {
    await refresh();
    await detail.getByRole("alert").waitFor();
    assert.equal(await detail.locator(".detail-header").count(), 0);
  } finally {
    sql("grant execute on function " + signature + " to authenticated");
  }
  await refresh();
  await ready();
  // Delay an already authorized response across navigation to another tenant's appointment.
  const [id, staff, ref] = sql(
    `select id,staff_id,booking_ref from reserve_internal.appointments where tenant_id='${t}' and staff_name='Alex Vale' order by start_ms limit 1`,
  ).split("|");
  let started, release;
  const captured = new Promise((resolve) => {
      started = resolve;
    }),
    hold = new Promise((resolve) => {
      release = resolve;
    });
  await page.route(
    "**/api/workspace/tenants/" + first + "/appointments/" + ownerId,
    async (route) => {
      const response = await route.fetch();
      started();
      await hold;
      await route.fulfill({ response }).catch(() => {});
    },
    { times: 1 },
  );
  await refresh();
  await captured;
  try {
    await open(t, id);
    await ready();
  } finally {
    release();
  }
  assert.ok((await detail.innerText()).includes(ref));
  assert.ok(!(await detail.innerText()).includes(reference));
  for (const unknown of [ownerId, randomUUID()]) {
    await open(t, unknown);
    await absent();
  }
  const resource = "tenants/" + t + "/staff-link",
    body = {
      staff,
      member_user: a.id,
      creation_key: await prepareBrowserDecision(
        call,
        b,
        resource,
        staff,
        a.id,
      ),
      expected_link: null,
      revoke_link: false,
    };
  assert.equal((await call(b, resource, "PUT", body)).status, 200);
  setRole(4);
  await open(t, id);
  await ready();
  assert.ok((await detail.innerText()).includes("Robin"));
  assert.equal(await detail.getByText("Appointment history").count(), 0);
  const other = sql(
    `select id from reserve_internal.staff_members where tenant_id='${t}' and name='Mira Lane'`,
  );
  const revise = (s) =>
    txn(
      `update reserve_internal.appointments set ${s},revision=revision+1 where id='${id}'`,
    );
  revise(
    `staff_id='${other}',staff_name='Mira Lane',start_ms=start_ms+864000000`,
  );
  await refresh();
  await absent();
  revise(`staff_id='${staff}',staff_name='Alex Vale'`);
  await refresh();
  await ready();
  const receipt = await (
    await call(
      b,
      resource +
        "?staff=" +
        staff +
        "&member_user=" +
        a.id +
        "&creation_key=" +
        body.creation_key,
    )
  ).json();
  assert.ok(receipt.link);
  assert.equal(
    (
      await call(b, resource, "PUT", {
        staff,
        member_user: a.id,
        expected_link: receipt.link,
        revoke_link: true,
      })
    ).status,
    200,
  );
  await refresh();
  await absent();
  const custom = randomUUID();
  txn(`insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${t}','CUSTOM','detail_browser','Appointment reader');
  insert into reserve.role_permissions values('${custom}','tenant.read'),('${custom}','appointments.read_all'),('${custom}','reports.view_value');
  delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${custom}')`);
  await open(t, id);
  await ready();
  assert.equal(await detail.getByText("Primary participant").count(), 0);
  assert.equal(await detail.getByText("Appointment history").count(), 0);
  setRole(2);
  await open(t, id);
  await ready();
  await detail.getByText("Appointment history").waitFor();
  const publicId=seedPublicVisit(txn,t,id);
  txn(`    update reserve_internal.services set name='New catalogue label',duration_minutes=45,revision=revision+1 where tenant_id='${t}'`);
  await open(t, publicId);
  await ready();
  await detail.getByText(/Public booking/).waitFor();
  assert.ok((await detail.innerText()).includes("Consultation"));
  assert.ok(!(await detail.innerText()).includes("New catalogue"));
  for (let i = 0; i < 12; i++)
    txn(
      `update reserve_internal.appointments set action_source='ADMIN',actor_user_id='${b.id}',confirmation='${i % 2 ? "PENDING" : "CONFIRMED"}',revision=revision+1 where id='${publicId}'`,
    );
  await refresh();
  await button("Next events").click();
  await ready();
  assert.equal(await detail.locator("ol li").count(), 3);
  await button("Previous events").click();
  await ready();
  assert.equal(await detail.locator("ol li").count(), 10);
  setRole(3);
  await page.goto(path(first));
  console.log(
    "PASS detail four entry paths, stable refresh and return, three viewports, delayed navigation, live dependency recovery, five roles, reassignment and withdrawal, foreign references, public origin, changed catalogue and paginated history",
  );
}

export function seedPublicVisit(txn,t,id) {
  const principal = randomUUID(),
    publicId = randomUUID();
  // These detail/lifecycle fixtures create a synthetic historical visit. Provision
  // its business explicitly on v52 and use a scoped principal in the same transaction.
  const current = txn("select to_regprocedure('reserve_internal.booking_admission(uuid,uuid)') is not null")==="t";
  const issue = current ? `insert into reserve_internal.booking_admission_changes(tenant_id,revision,default_mode,suspended,previous,actor_user_id,membership_id,request_key)
    select '${t}',1,'INSTANT',false,'{"mode":"STAFF_ONLY","suspended":false}',m.user_id,m.id,gen_random_uuid()
    from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id join reserve.roles r on r.id=mr.role_id
    where m.tenant_id='${t}' and m.status='ACTIVE' and r.code='owner' and not exists(select from reserve_internal.booking_admission_changes where tenant_id='${t}') limit 1;
    insert into reserve_internal.public_booking_principals(tenant_id,id,active_transaction,reviewed_service,admission_revision)
    select tenant_id,'${principal}',pg_current_xact_id(),service_id,(select max(revision) from reserve_internal.booking_admission_changes where tenant_id='${t}')
    from reserve_internal.appointments where id='${id}'` :
    `insert into reserve_internal.public_booking_principals(tenant_id,id) values('${t}','${principal}')`;
  txn(`${issue};
    insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,booking_source,action_source,origin_principal_id,revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    select '${publicId}',tenant_id,upper(substr(gen_random_uuid()::text,1,22)),staff_id,service_id,location_id,'SCHEDULED','PENDING','PUBLIC_BOOKING','PUBLIC_BOOKING','${principal}',1,service_name,staff_name,location_name,practitioner_timezone,location_timezone,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms+864000000 from reserve_internal.appointments where id='${id}';
    update reserve_internal.public_booking_principals set active_transaction=null where id='${principal}'`);
  return publicId;
}
