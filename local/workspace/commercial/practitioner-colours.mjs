import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { startJourneyBrowser } from "./browser.mjs";
import {
  request,
  rpc,
  sql,
  revokeSession,
  withFixtureClock,
  workerOrigin,
} from "../../practitioner-schedules/fixture.mjs";

export const automaticColour = id => ["#0F766E","#1D4ED8","#BE123C","#7E22CE","#B45309","#0369A1"][parseInt(id.slice(-2),16)%6];
const rose = "#BE123C",
  blue = "#0369A1";
const button = (page, name) => page.getByRole("button", { name, exact: true });
const shot = (page, name) => page.screenshot({ path: ".tmp/colour-" + name + ".png", fullPage: true });
const css = (card) =>
  card.evaluate((el) => globalThis.getComputedStyle(el).getPropertyValue("--staff-colour").trim());
const day = sql("select (now() at time zone 'Africa/Johannesburg')::date");
const instant = (time) => Date.parse(day + "T" + time + ":00+02:00");

export async function prepareSeries({ a, permit, retryConfirmedRollback }, calendar = {day,instant,zone:"Africa/Johannesburg"}) {
  const { day,instant,zone } = calendar;
  const { target, first, ids, staff, customers, services } = a;
  async function create(args) {
    const input = { ...args, target, receipt_only: false };
    const receipt = await retryConfirmedRollback(a, "commit_creation", input, await permit(a, input));
    return { input, receipt };
  }
  const series = (operation_key, action, input) =>
    a.call(first, "series_plan", { target, operation_key, action, input });
  const key = randomUUID();
  const preview = await series(key, "preview", {
    customer: ids.customer,
    practitioner: staff[0],
    location: ids.location,
    kind: "create",
    service: services[1],
    first: day,
    last: new Date(Date.parse(day) + 7 * 86400000).toISOString().slice(0, 10),
    time: "13:15",
    weeks: 1,
    weekdays: [new Date(day).getUTCDay() || 7],
    timezone: zone,
  });
  assert.equal(preview.items.length, 2);
  const confirmed = await series(key, "accept", { acknowledge: true });
  for (const step of confirmed.items) {
    assert.ok(step.decision,step.conflict);
    const decision = { ...step.decision };
    delete decision.minutes;
    await create({ ...decision, request_key: step.key });
  }
  const recurring = await series(key, "recover", {});
  assert.ok(recurring.items.every((x) => x.appointment));
  async function book(index, time, customer) {
    const args = {
      ...ids,
      practitioner: staff[index],
      customer: customers[customer],
      start_ms: instant(time),
    };
    const { review } = await a.call(first, "creation_review", args);
    return create({ ...args, review, request_key: randomUUID() });
  }
  return {book, recurring, recover:()=>series(key,"recover",{})};
}

async function prepare(context) {
  const {book,recurring,recover} = await prepareSeries(context);
  const original = await book(0, "09:00", 1);
  await book(1, "13:00", 2);
  return { original, book, recurring, recover };
}

async function denied(response) {
  const r = await response;
  const data = await r.json();
  assert.ok(
    [401, 403, 404].includes(r.status) ||
      [
        "unauthorized",
        "tenant_unavailable",
        "access_denied",
        "filter_unavailable",
        "location_unavailable",
        "staff_unavailable",
      ].includes(data.error),
    "Expected authority denial: " + r.status + " " + data.error,
  );
  assert.ok(!data.items && !data.staff && !data.revision);
}

export async function qualifyColours(context) {
  const { a, b, client, gateway, lifecycle, originals } = context;
  const { target, staff, owner, first, assigned } = a;
  const today = (u = first, args = {}) => a.call(u, "today_agenda", { target, ...args });
  const calendar = (u = first, args = {}) => a.call(u, "calendar_page", { target, ...args });
  const rows = async () => (await a.manage("list_tenant_staff", {})).staff;
  const edit = async (index, patch) => {
    const { staff_id, revision, ...attributes } = (await rows()).find(
      (x) => x.staff_id === staff[index],
    );
    return { target, staff: staff_id, expected: revision, attributes: { ...attributes, ...patch } };
  };
  const save = async (index, patch) => a.manage("save_tenant_staff", await edit(index, patch));
  // Only the existing booking evaluation clock is fixed. Session and grant checks use live time.
  const visits = await withFixtureClock(instant("07:00"), () => prepare(context));
  const { original, book, recurring, recover } = visits;
  const before = await today();
  assert.equal(before.items.length, 3);
  assert.ok(
    before.items.every((x) => !Object.hasOwn(x, "staffId") && /^#[A-F0-9]{6}$/.test(x.staffColour)),
  );
  const snapshot = () =>
    sql(`select md5(string_agg(to_jsonb(x)::text,',' order by to_jsonb(x)::text)) from reserve_internal.appointments x;
    select md5(string_agg(to_jsonb(x)::text,',' order by to_jsonb(x)::text)) from reserve_internal.eligibility_links x;
    select md5(string_agg(to_jsonb(x)::text,',' order by to_jsonb(x)::text)) from reserve_internal.services x;`);
  const availability = () => a.call(first, "creation_day", { ...a.ids, on_date: a.date });
  const persisted = snapshot(),
    offered = await availability();
  const stale = await edit(0, { practitioner_colour: "#FFFFFF" });
  const browser = await startJourneyBrowser(client, gateway);
  try {
    const root = workerOrigin + "/app/tenants/" + target + "/";
    const manager = (await browser.operator(owner, target)).page;
    const desk = (await browser.operator(first, target)).page;
    const own = (await browser.operator(assigned, target)).page;
    const cards = (page) => page.locator(".practitioner-record");
    async function open(page, view, count = ["Week", "Agenda"].includes(view) ? 4 : 3) {
      const path = view === "Today" ? "today" : "calendar?view=" + view + "&day=" + day;
      const read = page.waitForResponse((r) =>
        r.url().includes("/" + target + "/" + (view === "Today" ? "agenda" : "calendar") + "?"),
      );
      await page.goto(root + path);
      const response = await read;
      assert.match(response.headers()["cache-control"], /no-store/);
      if (view === "Today") assert.ok((await response.json()).items.every((x) => !("staffId" in x)));
      await cards(page).filter({ hasText: "Weekly series" }).first().waitFor({ timeout: 15000 });
      assert.equal(await cards(page).count(), count);
      if (view === "Day")
        await cards(page).filter({ hasText: "Weekly series" }).first().scrollIntoViewIfNeeded();
      assert.equal(
        await page.evaluate(
          () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
        ),
        true,
      );
    }
    async function choose(name, colour) {
      await button(manager, name + " · active").click();
      const picker = manager.getByLabel("Practitioner colour", { exact: true });
      const automatic = manager.getByLabel("Use automatic colour");
      if (colour) {
        await automatic.uncheck();
        await picker.fill(colour.toLowerCase());
      } else await automatic.check();
      await button(manager, "Save Staff").click();
      await manager.getByText(/Staff saved, revision/).waitFor();
      await manager.reload();
      await button(manager, name + " · active").click();
      if (colour) assert.equal((await picker.inputValue()).toUpperCase(), colour);
      else await manager.getByText("Automatic", { exact: true }).first().waitFor();
    }
    await manager.goto(root + "staff");
    await choose("Zola", "#7E22CE");
    await choose("Amina", "#0F766E");
    await desk.setViewportSize({ width: 1440, height: 1000 });
    for (const view of ["Today", "Day", "Week", "Agenda"]) {
      await open(desk, view);
      await shot(desk, "before-" + view);
    }
    await choose("Zola", rose);
    await manager
      .locator("form")
      .filter({ has: manager.getByLabel("Practitioner colour", { exact: true }) })
      .screenshot({ path: ".tmp/colour-manager-save.png" });
    await choose("Amina", blue);
    await choose("Zola", null);
    await open(desk, "Today");
    assert.deepEqual(await today(), {
      ...before,
      items: before.items.map((x) => (x.staff === "Amina" ? { ...x, staffColour: blue } : x)),
    });
    await shot(desk, "reset");
    await choose("Zola", rose);
    console.log("PASS Staff edit, reload and explicit reset on existing visits");
    const write = (args, u = owner) => rpc(u.access, "save_tenant_staff", args);
    assert.equal((await (await write(stale)).json()).error, "revision_conflict");
    for (const value of ["#abc", "#BE123C00", "red", " #BE123C", "#123456\n", ["#BE123C"], 42]) {
      const r = await write(await edit(0, { practitioner_colour: value }));
      assert.equal((await r.json()).error, "invalid_input");
    }
    const legacy = await save(0, {});
    assert.ok(legacy.staff.every((x) => !Object.hasOwn(x, "practitioner_colour")));
    const list = await request("/rest/v1/rpc/reserve_list_tenant_staff", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Reserve-Staff-Colour": "1",
        Authorization: "Bearer " + first.access,
      },
      body: JSON.stringify({ target }),
    });
    assert.ok((await list.json()).staff.every((x) => !Object.hasOwn(x, "practitioner_colour")));
    const after = await today();
    assert.deepEqual(
      after.items,
      before.items.map((x) => ({ ...x, staffColour: x.staff === "Zola" ? rose : blue })),
    );
    assert.equal(snapshot(), persisted);
    assert.deepEqual((await availability()).starts, offered.starts);
    for (const { input, receipt } of [
      original,
      { input: originals[0].args, receipt: originals[0].result },
    ])
      assert.deepEqual(
        await a.call(first, "commit_creation", { ...input, receipt_only: true }),
        receipt,
      );
    assert.deepEqual(await recover(), recurring);
    console.log(
      "PASS omission, stale CAS, invalid inputs, unchanged appointments, eligibility, pricing, starts and original receipts",
    );

    for (const u of [first, assigned, b.owner])
      await denied(write(await edit(0, { practitioner_colour: null }), u));
    await denied(rpc(assigned.access, "list_tenant_staff", { target }));
    await denied(rpc(b.owner.access, "list_tenant_staff", { target }));
    for (const name of ["calendar_page", "today_agenda"])
      await denied(rpc(b.first.access, name, { target }));
    await denied(rpc(assigned.access, "calendar_page", { target, practitioner: staff[1] }));
    await denied(rpc(first.access, "calendar_page", { target, location: b.location }));
    await denied(rpc(first.access, "today_agenda", { target, location: b.location }));
    await denied(write({ ...(await edit(0, {})), staff: b.staff[0] }));
    const { staff_id, revision, ...attributes } = (await b.manage("list_tenant_staff", {})).staff.find(
      (x) => x.staff_id === b.practitioner,
    );
    await b.manage("save_tenant_staff", {
      staff: staff_id,
      expected: revision,
      attributes: { ...attributes, practitioner_colour: "#B45309" },
    });
    assert.deepEqual(await today(), after);
    const other = await b.call(b.first, "calendar_page", { target: b.target, local_day: b.date });
    assert.equal(other.items[0].staff, "Zola");
    assert.equal(other.items[0].staffId, b.practitioner);
    assert.equal(other.items[0].staffColour, "#B45309");
    assert.equal((await today(assigned)).items.length, 2);
    assert.ok(
      (await calendar(assigned)).items.every((x) => x.staffId === staff[0] && x.staffColour === rose),
    );
    await open(own, "Today", 2);
    assert.equal(await cards(own).filter({ hasText: "Amina" }).count(), 0);
    await shot(own, "own");
    console.log(
      "PASS two businesses, other location denied, reception cannot edit and linked practitioner has only own visits",
    );

    for (const width of [1440, 390]) {
      await desk.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      for (const view of ["Today", "Day", "Week", "Agenda"]) {
        await open(desk, view);
        for (const card of await cards(desk).all()) {
          const text = await card.innerText();
          assert.match(text, /Zola|Amina/);
          assert.match(text, /Confirmation/);
          assert.match(text, /Scheduled/);
          assert.equal(await css(card), text.includes("Zola") ? rose : blue);
          assert.equal(await card.locator(".practitioner-dot").count(), 1);
        }
        await shot(desk, width + "-" + view);
      }
    }
    await desk.setViewportSize({ width: 1440, height: 1000 });
    await open(desk, "Today");
    const link = cards(desk).first().getByRole("link");
    await link.focus();
    await desk.keyboard.press("Tab");
    await desk.keyboard.press("Shift+Tab");
    assert.equal(
      await link.evaluate(
        (el) => el.matches(":focus-visible") && globalThis.getComputedStyle(el).outlineStyle !== "none",
      ),
      true,
    );
    console.log("PASS four views, 1440 and 390 CSS pixels, keyboard focus and weekly series");
    const booking = original.receipt.appointment_id;
    await withFixtureClock(instant("07:00"), async () => {
      const offer = await a.call(first, "named_move_day", {
        target,
        booking,
        expected: 1,
        on_date: day,
        destination: staff[1],
      });
      assert.ok(offer.starts.includes(instant("09:00")));
      await lifecycle(a, "move_scheduled_appointment", {
        booking,
        expected: 1,
        service: a.service,
        location: a.location,
        practitioner: staff[1],
        start_ms: instant("09:00"),
        review: offer.review,
      });
      const moved = (await today()).items.find((x) => x.id === booking);
      assert.deepEqual([moved.staff, moved.staffColour, moved.revision], ["Amina", blue, 2]);
      assert.ok(!(await today(assigned)).items.some((x) => x.id === booking));
      await open(desk, "Today");
      await shot(desk, "reassigned");
      const visit = recurring.items[0].appointment;
      const move = await a.call(first, "named_move_day", {
        target,
        booking: visit,
        expected: 1,
        on_date: day,
        destination: staff[0],
      });
      assert.ok(move.starts.includes(instant("13:30")));
      await lifecycle(a, "move_scheduled_appointment", {
        booking: visit,
        expected: 1,
        service: a.services[1],
        location: a.location,
        practitioner: staff[0],
        start_ms: instant("13:30"),
        review: move.review,
      });
      const exception = snapshot();
      await save(0, { practitioner_colour: "#FFFFFF" });
      await save(1, { practitioner_colour: "#000000" });
      assert.equal(snapshot(), exception);
      await open(desk, "Today");
      await cards(desk).filter({ hasText: "Visit 1 · Exception" }).waitFor();
      await shot(desk, "test-extremes");
      await save(0, { practitioner_colour: rose });
      await save(1, { practitioner_colour: blue });
      await save(1, { name: "Zola" });
      const duplicate = await book(1, "10:00", 2);
      const visits = (await calendar()).items;
      const same = visits.find((x) => x.id === duplicate.receipt.appointment_id);
      assert.deepEqual([same.staff, same.staffColour], ["Zola", blue]);
      assert.ok(visits.some((x) => x.staff === "Zola" && x.staffColour === rose));
      assert.equal(visits.find((x) => x.id === booking).staff, "Amina");
      await save(1, { practitioner_colour: rose });
      assert.equal((await today()).items.find((x) => x.id === booking).staffColour, rose);
      const automatic = automaticColour(staff[1]);
      if (automatic === rose) await save(1, { practitioner_colour: blue });
      await save(1, { status: "ARCHIVED" });
      for (const read of [today,calendar]) {
        const archived = (await read()).items.find((x) => x.id === booking);
        assert.equal(archived.staff, "Amina");
        assert.equal(archived.staffColour, automatic);
      }
    });
  } finally {
    await browser.close();
  }
  console.log(
    "PASS new booking, live reassignment, duplicate names and colours, archive and historical snapshots",
  );

  // Create real tied starts in the second business through authorised dispatch.
  await withFixtureClock(instant("07:00"), async () => {
    for (let i = 0; i < 13; i++)
      for (const j of [0, 1]) {
        const slot = instant(i < 8 ? "08:00" : "13:00") + (i < 8 ? i : i - 8) * 1800000;
        const selection = {
          ...b.ids,
          practitioner: b.staff[j],
          customer: b.customers[j],
          start_ms: slot,
        };
        const { review } = await b.call(b.first, "creation_review", selection);
        const input = { ...selection, review, request_key: randomUUID(), receipt_only: false };
        await context.retryConfirmedRollback(
          b,
          "commit_creation",
          input,
          await context.permit(b, input),
        );
      }
  });
  for (const name of ["today_agenda", "calendar_page"]) {
    const read = (u, args = {}) => b.call(u, name, { target: b.target, location: b.location, ...args });
    const page = await read(b.first);
    assert.ok(page.more && page.items.length === 25);
    const last = page.items.at(-1);
    const next = await read(b.first, {
      local_day: page.day,
      after_id: last.id,
      after_start: last.start,
      ...(page.scope ? { expected_scope: page.scope } : {}),
    });
    assert.equal(next.more, false);
    assert.equal(next.items.length, 1);
    assert.equal(last.start, next.items[0].start);
    const all = [...page.items, ...next.items];
    assert.equal(new Set(all.map((x) => x.id)).size, 26);
    assert.ok(
      all.every((x) =>
        x.staff === "Zola" ? x.staffColour === "#B45309" : /^#[0-9A-F]{6}$/.test(x.staffColour),
      ),
    );
    const own = (await read(b.assigned)).items;
    assert.equal(own.length, 13);
    assert.ok(own.every((x) => x.staffColour === "#B45309"));
  }
  const update = await edit(0, { practitioner_colour: null });
  await revokeSession(owner.access);
  await denied(rpc(owner.access, "save_tenant_staff", update));
  await revokeSession(first.access);
  for (const name of ["today_agenda", "calendar_page"])
    await denied(rpc(first.access, name, { target }));
  console.log(
    "PASS page boundary, tied starts, location filters, withdrawn manager and reception sessions",
  );
}
