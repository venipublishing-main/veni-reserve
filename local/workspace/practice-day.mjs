import assert from "node:assert/strict";
import console from "node:console";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { writeFileSync } from "node:fs";
import { sql } from "../practitioner-schedules/fixture.mjs";

export async function practiceDay({
  pages: [mgr, reception, colleague, assigned],
  accounts,
  ensureSession,
  app,
  tenant,
  dir,
  preview,
}) {
  const base = app + "/app/tenants/" + tenant + "/",
    samples = [];
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const input = (page, name) =>
    page.locator(
      "xpath=.//label[normalize-space(text()[1])=" +
        JSON.stringify(name) +
        "]//input | .//label[normalize-space(text()[1])=" +
        JSON.stringify(name) +
        "]//select | .//label[normalize-space(text()[1])=" +
        JSON.stringify(name) +
        "]//textarea",
    );
  const visit = (p, view) => p.goto(base + view);
  const names = ["Eye examination", "Frame fitting"],
    people = ["Dr Linden", "Dr Reed"],
    place = "Main practice";
  // Pick a real operational timezone where the synthetic desk is currently open.
  // This permits a genuine elapsed-grace no-show on any runner, without a test clock.
  const now = new Date();
  const zones = [
    "Africa/Johannesburg",
    "Europe/London",
    "Asia/Dubai",
    "Asia/Kolkata",
    "Asia/Bangkok",
    "Asia/Tokyo",
    "Australia/Sydney",
    "Pacific/Auckland",
    "Pacific/Honolulu",
    "America/Los_Angeles",
    "America/Denver",
    "America/New_York",
    "America/Sao_Paulo",
  ];
  const zone = zones.find((timeZone) =>
    [8, 9, 10, 13, 14, 15].includes(
      Number(
        new Intl.DateTimeFormat("en-GB", {
          timeZone,
          hour: "2-digit",
          hourCycle: "h23",
        }).format(now),
      ),
    ),
  );
  assert.ok(zone, "A supported rehearsal timezone must be open");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(
    now,
  );
  const dayNames = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
  ];
  const dayOff = new Date(today + "T12:00:00Z").getUTCDay() === 0 ? 1 : 0;
  function workDate(offset) {
    const date = new Date(today + "T12:00:00Z");
    while (offset > 0) {
      date.setUTCDate(date.getUTCDate() + 1);
      if (date.getUTCDay() !== dayOff) offset--;
    }
    return date.toISOString().slice(0, 10);
  }
  const later = workDate(2);
  async function save(p, label, endpoint) {
    const tick = performance.now();
    const pending = p.waitForResponse(
      (r) =>
        r.url().includes("/api/workspace/") &&
        r
          .url()
          .split("?")[0]
          .endsWith("/" + endpoint) &&
        r.request().method() !== "GET" &&
        (endpoint !== "team" ||
          r.request().postDataJSON()?.action === "invite") &&
        (!["sources", "form"].includes(endpoint) ||
          r.request().postDataJSON()?.expected != null),
    );
    await button(p, label).click();
    const res = await pending;
    assert.ok(
      res.ok(),
      label +
        " HTTP " +
        res.status() +
        " " +
        (!res.ok() ? (await res.json()).error : ""),
    );
    console.log("Saved through workspace", label);
    samples.push({ label, ms: Math.round(performance.now() - tick) });
  }
  async function shot(p, name) {
    assert.ok(
      await p.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
      "Horizontal overflow " + name,
    );
    await p.screenshot({ path: join(dir, name + ".png") });
  }
  await visit(mgr, "settings");
  await input(mgr, "display name").fill("Daylight Optometry");
  await input(mgr, "timezone").fill(zone);
  await save(mgr, "Save business settings", "settings");
  await visit(mgr, "locations");
  await button(mgr, "Add Location").click();
  await input(mgr, "Location name").fill(place);
  await save(mgr, "Save Location", "locations");
  await visit(mgr, "services");
  for (const [i, name] of names.entries()) {
    await button(mgr, "Add Service").click();
    await input(mgr, "Service name").fill(name);
    await input(mgr, "Appointment duration (minutes)").fill(i ? "15" : "30");
    await input(mgr, "Buffer after (minutes)").fill(i ? "5" : "0");
    await mgr.getByLabel(/Eligible for future online booking/).uncheck();
    await save(mgr, "Save Service", "services");
  }
  await visit(mgr, "staff");
  for (const name of people) {
    await button(mgr, "Add Staff Member").click();
    await input(mgr, "Internal Staff name").fill(name);
    await mgr.getByLabel(/May participate in online bookings/).uncheck();
    await save(mgr, "Save Staff", "staff");
  }
  async function relate(kind, records) {
    await button(mgr, "Add " + kind).click();
    const form = mgr
      .locator("form")
      .filter({ has: button(mgr, "Save relationship") });
    for (const [label, name] of Object.entries(records))
      await input(form, label).selectOption({ label: name + " · active" });
    await save(mgr, "Save relationship", "eligibility");
  }
  for (const name of names)
    await relate("SERVICE · LOCATION", { Service: name, Location: place });
  for (const [i, name] of people.entries()) {
    await relate("STAFF · LOCATION", { "Staff Member": name, Location: place });
    for (const svc of i ? [names[0]] : names)
      await relate("STAFF · SERVICE", { "Staff Member": name, Service: svc });
  }
  console.log(
    "Browser manager saved business, location, services, staff and seven eligibility links",
  );
  for (const [i, member] of [reception, colleague, assigned].entries()) {
    await button(mgr, "Load practice team").click();
    await input(mgr, "Account email").fill(accounts[i].credentials.email);
    await input(mgr, "Practice role").selectOption(
      i === 2 ? "staff" : "reception",
    );
    await save(mgr, "Issue invitation", "team");
    await mgr
      .getByText(/Invitation issued. Share the code privately/)
      .waitFor();
    const code = await mgr.locator("input[readonly]").inputValue();
    assert.match(code, /^[a-f0-9]{64}$/);
    assert.equal(
      sql(
        "select count(*) from reserve_internal.invitations where tenant_id='" +
          tenant +
          "' and target_email='" +
          accounts[i].credentials.email +
          "' and token_verifier=extensions.digest('" +
          code +
          "','sha256')",
      ),
      "1",
      "Displayed code is bound to the intended synthetic recipient",
    );
    await member.goto(app + "/app");
    await member.getByText("Join a practice", { exact: true }).click();
    await input(member, "Private invitation code").fill(code);
    await save(member, "Accept practice invitation", "join-practice");
    await member.waitForURL("**/tenants/" + tenant + "/overview");
    await button(mgr, "Hide code").click();
    // A signed-in operator at another desk opens the workspace when needed.
    await member.goto("about:blank");
  }
  await button(mgr, "Load practice team").click();
  await input(mgr, "Practice member").selectOption({
    label: accounts[2].credentials.email,
  });
  await input(mgr, "Staff record").selectOption({ label: people[0] });
  await button(mgr, "Check selected pair").click();
  await button(mgr, "Confirm verified identity and link").click();
  await mgr.getByText("Practitioner identity link verified.").waitFor();
  await visit(mgr, "settings");
  await button(mgr, "Load booking limits").click();
  await input(mgr, "Minimum notice (minutes)").fill("0");
  await input(mgr, "Booking horizon (days)").fill("45");
  await save(mgr, "Save booking limits", "save-defaults");
  await input(mgr, "No-show grace (minutes)").fill("0");
  await save(mgr, "Save grace period", "save-grace");
  const practice = mgr.getByRole("region", { name: "Practice scheduling" });
  for (const [i, name] of people.entries()) {
    await input(practice, "Practitioner").selectOption({ label: name });
    await input(practice, "Location").selectOption({ label: place });
    await button(mgr, "Load working week").click();
    if (i === 0) {
      await input(practice, "Sunday").fill("10:00-09:00");
      await button(mgr, "Save working week").click();
      await mgr.getByText(/Use separate, ordered daytime intervals/).waitFor();
    }
    for (const day of [
      "Sunday",
      "Monday",
      "Tuesday",
      "Wednesday",
      "Thursday",
      "Friday",
      "Saturday",
    ])
      await input(practice, day).fill(
        day === dayNames[dayOff] ? "" : "08:00-12:00, 13:00-17:00",
      );
    await save(mgr, "Save working week", "save-week");
    for (const service of i ? [names[0]] : names) {
      await input(practice, "Service").selectOption({ label: service });
      await button(mgr, "Load capacity settings").click();
      await input(mgr, "Grid in minutes").fill(i ? "5" : "15");
      for (const label of [
        "Practitioner depends on an external diary",
        "Location requires separate opening hours",
        "Location capacity must be reserved",
        "Service requires shared equipment or another resource",
      ])
        await input(practice, label).selectOption("false");
      await mgr.getByLabel(/Require attendance confirmation/).check();
      await save(mgr, "Save capacity requirements", "sources");
    }
  }
  await button(mgr, "Open booking admission").click();
  await mgr.getByLabel("Suspend all public submissions").check();
  await button(mgr, "Review admission change").click();
  await button(mgr, "Confirm admission change").click();
  await mgr.getByText(/Saved booking admission at revision/).waitFor();
  await input(practice, "Service").selectOption({ label: names[1] });
  await button(mgr, "Load internal service wording").click();
  await input(mgr, "Practice booking contact format").selectOption("email");
  await input(mgr, "Wording for the customer").fill("Preferred frame style");
  await save(mgr, "Save wording", "form");
  await mgr.getByText("Wording saved.", { exact: true }).waitFor();
  await input(mgr, "Item type").selectOption("booking_terms");
  await input(mgr, "Wording for the customer").fill("Confirm fitting terms");
  await mgr.getByLabel("Response required").check();
  await save(mgr, "Save wording", "form");
  await mgr.getByText("Wording saved.", { exact: true }).waitFor();
  await button(mgr, "Open capture policies").click();
  await mgr.getByLabel("Booking terms · In person").check();
  await button(mgr, "Review policy changes").click();
  await button(mgr, "Confirm policy changes").click();
  await mgr.getByText(/Saved capture policies at revision/).waitFor();
  for (const kind of ["absence", "extra"]) {
    await input(practice, "Local date").fill(
      workDate(kind === "extra" ? 5 : 4),
    );
    await button(mgr, "Load date").click();
    await input(practice, "Change").selectOption(kind);
    await input(practice, "From").fill(kind === "extra" ? "12:00" : "08:00");
    await input(practice, "Until").fill(kind === "extra" ? "12:15" : "09:00");
    await save(
      mgr,
      "Save date change",
      kind === "extra" ? "extra" : "exception",
    );
  }
  for (const [name, width, height] of [
    ["desktop", 1280, 900],
    ["tablet", 820, 1024],
    ["mobile", 390, 844],
  ]) {
    await mgr.setViewportSize({ width, height });
    await button(mgr, "Load working week").focus();
    await mgr.keyboard.press("Tab");
    assert.ok(
      await mgr.evaluate(
        () => globalThis.document.activeElement?.tagName !== "BODY",
      ),
    );
    await shot(mgr, "manager-" + name);
  }
  console.log(
    "Browser manager configured invitations, verified staff link, week, grid, source boundaries, suspension and service wording",
  );
  await ensureSession(reception);
  async function readSurface(view, endpoint) {
    const reply = reception.waitForResponse((r) =>
      r.url().includes("/" + endpoint + "?"),
    );
    await visit(reception, view);
    assert.equal((await reply).status(), 200, view);
  }
  await readSurface("today", "agenda");
  await reception
    .getByText("Loading agenda…", { exact: true })
    .waitFor({ state: "hidden" });
  await shot(reception, "reception-today");
  await readSurface("calendar", "calendar");
  // The server document must not accept customer input before React owns it.
  for (const view of ["clients", "booking"]) {
    const response = await reception.request.get(base + view);
    assert.equal(response.status(), 200);
    const initial = await reception.evaluate((html) => {
      const main = new globalThis.DOMParser().parseFromString(html, "text/html").querySelector("#workspace-main");
      return {
        waiting: main?.querySelector('[role="status"]')?.textContent,
        fields: main?.querySelectorAll("input, textarea").length,
      };
    }, await response.text());
    assert.deepEqual(initial, { waiting: "Opening customer workspace…", fields: 0 });
  }
  async function register(given) {
    await visit(reception, "booking");
    await button(reception, "Register new customer").click();
    await input(reception, "Given name").fill(given);
    await input(reception, "Surname").fill("Lake");
    await input(reception, "Email (optional)").fill(
      given === "Max" ? "max@example.invalid" : "family@example.invalid",
    );
    await button(reception, "Review registration").click();
    await button(reception, "Confirm distinct customer registration").click();
    await reception
      .getByRole("heading", { name: "Customer registered" })
      .waitFor();
    await button(reception, "Finish registration").click();
    await button(reception, "Register new customer").waitFor();
  }
  for (const name of ["Alex", "Sam", "Max"]) await register(name);
  await visit(reception, "clients");
  const search = "Full name, email, phone or customer ID";
  await input(reception, search).fill("family@example.invalid");
  await button(reception, "Find customer").click();
  await reception.getByRole("button", { name: /Sam Lake/ }).waitFor();
  await reception.getByRole("button", { name: /Alex Lake/ }).click();
  const contactVisible = [];
  for (let i = 0; i < 6; i++) {
    await button(reception, "Edit contact details").click();
    await input(reception, "Email").fill(
      i % 2 ? "alex@example.invalid" : "alex-office@example.invalid",
    );
    await button(reception, "Review changes").click();
    const started = performance.now();
    await save(reception, "Confirm contact correction", "commit");
    await reception
      .getByText("Correction recorded at revision " + (i + 2) + ".", {
        exact: true,
      })
      .waitFor();
    if (i) contactVisible.push(Math.round(performance.now() - started));
  }
  const sorted = contactVisible.toSorted((a, b) => a - b);
  const contactTiming = {
    warmups: 1,
    samples: sorted.length,
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1],
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    max: sorted.at(-1),
    over_5000: sorted.filter((x) => x > 5000).length,
  };
  console.log(
    "Contact correction click to visible receipt, milliseconds",
    JSON.stringify(contactTiming),
  );
  let noShowAt;
  async function book(
    given,
    date,
    interrupted,
    service = names[0],
    person = people[0],
  ) {
    await visit(reception, "booking");
    await input(reception, search).fill(given + " Lake");
    await button(reception, "Find customer").click();
    await reception
      .getByRole("button", { name: new RegExp(given + " Lake") })
      .click();
    for (const label of [service, place, person])
      await button(reception, label).click();
    await input(reception, "Practitioner’s local date").fill(date);
    const availabilityTick = performance.now();
    await button(reception, "Find times").click();
    const start = reception.getByLabel(/Available time/);
    await start.waitFor();
    samples.push({
      label: "Find times to displayed list",
      ms: Math.round(performance.now() - availabilityTick),
    });
    if (person === people[1]) {
      await start.waitFor();
      noShowAt = await start
        .locator("option")
        .evaluateAll((options) =>
          options
            .map((o) => Number(o.value))
            .find((ms) => ms > Date.now() + 90000),
        );
      assert.ok(noShowAt);
      await start.selectOption(String(noShowAt));
    } else await start.selectOption({ index: 1 });
    await button(reception, "Review booking").click();
    if (service === names[1]) {
      await reception.getByLabel("Capture channel").selectOption("in_person");
      await reception
        .getByLabel("Booking email address")
        .fill("frame@example.invalid");
      await reception.getByLabel(/Preferred frame style/).fill("Round");
      await reception.getByLabel(/Confirm fitting terms/).selectOption("true");
      await button(reception, "Review appointment").click();
    }
    if (interrupted)
      await reception.route(
        "**/creation/commit",
        async (route) => {
          assert.ok((await route.fetch()).ok());
          await route.abort("failed");
        },
        { times: 1 },
      );
    const commitmentTick = performance.now();
    await button(reception, "Confirm booking").click();
    if (interrupted) {
      const tick = performance.now();
      await button(reception, "Check booking receipt").click();
      await reception
        .getByRole("heading", { name: "Appointment booked" })
        .waitFor();
      samples.push({
        label: "Original receipt to displayed booking",
        ms: Math.round(performance.now() - tick),
      });
    }
    await reception
      .getByRole("heading", { name: "Appointment booked" })
      .waitFor();
    if (!interrupted)
      samples.push({
        label: "Confirm booking to displayed appointment",
        ms: Math.round(performance.now() - commitmentTick),
      });
    const detailTick = performance.now();
    await reception
      .getByRole("link", { name: "Open appointment", exact: true })
      .click();
    await button(reception, "Check in").waitFor();
    samples.push({
      label: "Open appointment to available detail",
      ms: Math.round(performance.now() - detailTick),
    });
    return reception.url();
  }
  await ensureSession(reception);
  const missed = await book("Max", today, false, names[0], people[1]);
  await book("Alex", today, true, names[1]);
  async function recordDecision(action, confirmed) {
    const tick = performance.now();
    await button(reception, action).click();
    await reception.getByText(confirmed).first().waitFor();
    samples.push({
      label: action + " to visible receipt",
      ms: Math.round(performance.now() - tick),
    });
  }
  await recordDecision("Mark confirmed", /Confirmation recorded at revision/);
  await recordDecision("Check in", /Check-in recorded at revision/);
  await recordDecision("Start service", /Service started at revision/);
  await button(reception, "Complete service").click();
  await recordDecision("Confirm completion", /Service completed at revision/);
  await shot(reception, "completed");
  const affected = await book("Sam", later, false);
  if (await ensureSession(mgr)) {
    await visit(mgr, "settings");
    await input(practice, "Practitioner").selectOption({ label: people[1] });
    await input(practice, "Location").selectOption({ label: place });
    await input(practice, "Service").selectOption({ label: names[0] });
  }
  await input(practice, "Local date").fill(later);
  await button(mgr, "Load date").click();
  await input(practice, "From").fill("");
  await input(practice, "Until").fill("");
  await input(practice, "Change").selectOption("closure");
  await save(mgr, "Save date change", "exception");
  await readSurface("calendar", "calendar");
  if(sql("select to_regprocedure('public.reserve_review_impacts(uuid,bigint,uuid,boolean)') is not null")==="t"){
    const panel=reception.locator("details").filter({has:reception.locator("summary",{hasText:"Appointments affected by schedule changes"})});
    await panel.locator("summary").click();
    const readBatch=async(label)=>{
      const [res]=await Promise.all([reception.waitForResponse(r=>r.url().endsWith("/practice/impacts")),
        panel.getByRole("button",{name:label}).click()]);
      assert.equal(res.status(),200);
      await panel.locator("fieldset:not([disabled])").waitFor();
      return res.json();
    };
    let batch=await readBatch("Review future appointments");
    const row=panel.getByRole("listitem").filter({has:reception.locator('a[href*="'+affected.split("/").at(-1).split("?")[0]+'"]')});
    const tracked=affected.split("/").at(-1).split("?")[0];
    while(!batch.items.some(item=>item.id===tracked)){
      assert.ok(batch.next,"Affected visit was missing from the review");
      batch=await readBatch("Review next batch");
    }
    await row.getByRole("combobox").selectOption("contacted");
    await row.getByRole("button",{name:"Record follow-up"}).click();
    await panel.getByText("Follow-up recorded.",{exact:true}).waitFor();
  }
  await reception.getByLabel("Date", { exact: true }).fill(later);
  await reception
    .locator('main a[href*="/appointments/' + affected.split("/").at(-1) + '"]')
    .first()
    .click();
  await button(reception, "Check in").waitFor();
  assert.equal(
    Number(
      sql(
        "select count(*) from reserve_internal.appointments where tenant_id='" +
          tenant +
          "'",
      ),
    ),
    3,
  );
  await button(reception, "Reschedule appointment").click();
  await reception
    .getByLabel("Practitioner", { exact: true })
    .selectOption({ label: people[1] });
  await reception.getByLabel(/Practitioner-local date/).fill(workDate(3));
  await reception
    .getByLabel("Available time", { exact: true })
    .selectOption({ index: 1 });
  await button(reception, "Review move").click();
  await recordDecision(
    "Confirm reschedule",
    /Appointment rescheduled at revision/,
  );
  await button(reception, "Cancel appointment").click();
  await reception
    .getByLabel(/Cancellation reason/)
    .selectOption("BUSINESS_REQUEST");
  await recordDecision(
    "Confirm cancellation",
    /Appointment cancelled at revision/,
  );
  await button(mgr, "Withdraw date change").click();
  while (Date.now() < noShowAt + 1000)
    await delay(Math.min(30000, noShowAt + 1000 - Date.now()));
  await ensureSession(reception);
  await reception.goto(missed);
  await button(reception, "Mark no-show").click();
  await recordDecision("Confirm no-show", /No-show recorded at revision/);
  assert.equal(
    sql(
      "select string_agg(status::text,',' order by status::text) from reserve_internal.appointments where tenant_id='" +
        tenant +
        "'",
    ),
    "CANCELLED,COMPLETED,NO_SHOW",
  );
  for (const table of ["booking_answers", "booking_consent_evidence"])
    assert.equal(
      sql(
        "select count(*) from reserve_internal." +
          table +
          " where tenant_id='" +
          tenant +
          "'",
      ),
      "1",
    );
  // Both desks see the same recorded outcome. Assigned-only staff cannot open the other practitioner's visit.
  for (const [page, person, allowed] of [
    [colleague, accounts[1], true],
    [assigned, accounts[2], false],
  ]) {
    await ensureSession(page);
    const response = await page.request.get(
      app +
        "/api/workspace/tenants/" +
        tenant +
        "/appointments/" +
        missed.split("/").at(-1),
      { headers: { "X-Reserve-Subject": person.id } },
    );
    if (allowed) {
      assert.equal(
        response.status(),
        200,
        "Reception can retrieve this same visit",
      );
    } else {
      assert.equal(response.status(), 422);
      assert.deepEqual(await response.json(), {
        error: "appointment_unavailable",
      });
    }
  }
  const summary = { date: today, timezone: zone, samples, contactTiming };
  if (!preview) {
    await reception.getByText("Account", { exact: true }).first().click();
    await Promise.all([
      reception.waitForURL(app + "/"),
      button(reception, "Sign out of this browser").click(),
    ]);
    const gate = await reception.request.get(base + "booking", {
      maxRedirects: 0,
    });
    assert.ok([302, 303].includes(gate.status()));
    const denied = await reception.request.get(
      app + "/api/workspace/tenants/" + tenant + "/context",
    );
    assert.equal(denied.status(), 401);
    assert.equal(await button(reception, "Find customer").count(), 0);
  }
  if (preview) {
    for (const [page, surface] of [
      [mgr, "settings"],
      [reception, "calendar"],
      [colleague, "today"],
      [assigned, "today"],
    ]) {
      await ensureSession(page);
      await visit(page, surface);
    }
  }
  writeFileSync(
    join(dir, "working-day.json"),
    JSON.stringify(summary, null, 2),
  );
  console.log("Browser practice rehearsal", JSON.stringify(summary));
}
