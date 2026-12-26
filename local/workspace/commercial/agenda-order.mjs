import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import console from "node:console";
import { writeFileSync } from "node:fs";
import { prepareSeries, automaticColour } from "./practitioner-colours.mjs";
import {
  sql,
  withFixtureClock,
  request,
  revokeSession,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";
import { qualifyBrowser } from "./agenda-order-browser.mjs";

import { zone, offset } from "./agenda-zone.mjs";
const day = sql("select (now() at time zone '" + zone + "')::date");
const instant = (time) => Date.parse(day + "T" + time + ":00" + offset);
async function save(a, index, patch) {
  const { staff_id, revision, ...fields } = (await a.manage("list_tenant_staff", {})).staff.find(
    (x) => x.staff_id === a.staff[index],
  );
  await a.manage("save_tenant_staff", {
    staff: staff_id,
    expected: revision,
    attributes: { ...fields, ...patch },
  });
}
export async function setupOrder(context) {
  const { a, lifecycle } = context;
  const { target, first, staff } = a;
  const ids = [];
  await save(a, 0, { practitioner_colour: "#BE123C" });
  await save(a, 1, { practitioner_colour: "#0369A1" });
  await withFixtureClock(instant("07:00"), async () => {
    const { book, recurring } = await prepareSeries(context, { day, instant, zone });
    const visit = recurring.items[0].appointment;
    const offer = await a.call(first, "named_move_day", {
      target,
      booking: visit,
      expected: 1,
      on_date: day,
      destination: staff[0],
    });
    await lifecycle(a, "move_scheduled_appointment", {
      booking: visit,
      expected: 1,
      practitioner: staff[0],
      service: a.services[1],
      location: a.location,
      review: offer.review,
      start_ms: instant("13:30"),
    });
    for (let i = 0; i < 13; i++)
      for (const j of i < 8 ? [0, 1, 2, 3] : [4, 1, 2, 3]) {
        const hour = (i < 8 ? 8 : 9) + Math.floor(i / 2);
        const time = String(hour).padStart(2, "0") + (i % 2 ? ":30" : ":00");
        const { receipt } = await book(j, time, (i + j) % 3);
        ids.push(receipt.appointment_id);
      }
    await lifecycle(a, "cancel_scheduled_appointment", {
      booking: ids[5],
      expected: 1,
      reason: "OTHER",
    });
  });
  await withFixtureClock(instant("11:50"), async () => {
    for (let i = 0; i < 3; i++) {
      let expected = 1;
      for (const op of [
        "confirm_pending_appointment",
        "check_in_appointment",
        "start_service_appointment",
        "complete_service_appointment",
      ].slice(0, i + 2)) {
        const result = await lifecycle(a, op, { booking: ids[i], expected });
        expected = result.revision;
      }
    }
  });
  console.log(
    "PASS 53 real scheduled visits including weekly exception and four lifecycle transitions, plus range fixtures",
  );
  return ids;
}
const labels = {
  SCHEDULED: "Scheduled",
  CHECKED_IN: "Checked in",
  IN_PROGRESS: "In progress",
  COMPLETED: "Completed",
  CANCELLED: "Cancelled",
  NO_SHOW: "No-show",
};
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function expected(rows, order) {
  const [field, dir] = order.split(".");
  function key(x) {
    if (field === "time") return x.start;
    const label = field === "status" ? labels[x.status] : field === "practitioner" ? x.staff : x[field];
    return label?.normalize("NFC").replace(/[A-Z]/g, (c) => c.toLowerCase());
  }
  return [...rows].sort((a, b) => {
    const x = key(a),
      y = key(b);
    return (
      (x === undefined || y === undefined
        ? Number(x === undefined) - Number(y === undefined)
        : (dir === "asc" ? 1 : -1) * compare(x, y)) ||
      a.start - b.start ||
      compare(a.id, b.id)
    );
  });
}
const idsOf = (rows) => rows.map((r) => r.id);
const ranges = {
  today: { section: "agenda" },
  upcoming: { section: "upcoming" },
  attention: { section: "attention" },
  calendar: { span: 7 },
};
function provider(user, target, range, order, cursor = {}, args = {}) {
  const name = range.span ? "calendar_page" : "today_agenda";
  const { boundary, ...after } = cursor;
  return request("/rest/v1/rpc/reserve_" + name, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + user.access,
      ...(order ? { "X-Reserve-Order": order } : {}),
      ...(boundary ? { "X-Reserve-Boundary": boundary } : {}),
    },
    body: JSON.stringify({ target, local_day: day, ...range, ...after, ...args }),
  });
}
function continuation(page) {
  const last = page.items.at(-1);
  return {
    after_id: last.id,
    after_start: last.start_ms ?? last.start,
    ...(page.boundary ? { boundary: page.boundary } : {}),
    ...(page.scope ? { expected_scope: page.scope } : {}),
  };
}
async function read(...args) {
  const r = await provider(...args);
  const page = await r.json();
  assert.ok(r.ok && page && !page.error, JSON.stringify([r.status, page?.message, page?.error]));
  assert.equal(page.order, args[3]);
  assert.ok(page.items.length <= 25);
  return page;
}
async function traverse(user, target, range, order, args = {}) {
  const rows = [],
    counts = [],
    cursors = [];
  let cursor = {},
    page;
  do {
    assert.ok(counts.length < 10);
    page = await read(user, target, range, order, cursor, args);
    counts.push(page.items.length);
    rows.push(...page.items);
    if (page.more) {
      assert.equal(page.items.length, 25);
      cursor = continuation(page);
      if (order) assert.match(cursor.boundary, /^[a-f0-9]{64}$/);
      cursors.push(cursor);
    }
  } while (page.more);
  assert.equal(new Set(idsOf(rows)).size, rows.length);
  return { rows, counts, cursors };
}
async function matrix(a) {
  const { target, first } = a;
  const results = {};
  const views = {};
  for (const [view, range] of Object.entries(ranges)) {
    const base = await traverse(first, target, range);
    views[view] = base.rows;
    if (view === "today" || view === "calendar") {
      assert.deepEqual(base.counts, [25, 25, view === "today" ? 3 : 4]);
      assert.equal(base.rows[24].start, base.rows[25].start);
      assert.equal(base.rows[49].start, base.rows[50].start);
    }
    assert.ok(base.rows.length);
    assert.deepEqual(idsOf(base.rows), idsOf(expected(base.rows, "time.asc")));
    results[view] = { legacy: idsOf(base.rows) };
    for (const field of ["time", "customer", "service", "practitioner", "status"])
      for (const dir of ["asc", "desc"]) {
        const order = field + "." + dir;
        const expectedIds = idsOf(expected(base.rows, order));
        const { rows, counts } = await traverse(first, target, range, order);
        assert.deepEqual(idsOf(rows), expectedIds, view + " " + order);
        assert.deepEqual(rows, expected(base.rows, order));
        if (!range.span) assert.ok(!rows.some((x) => "staffId" in x));
        results[view][order] = { counts, expected: expectedIds, actual: idsOf(rows) };
      }
    console.log("PASS", view, base.counts.join("+"), "ten complete ID sequences and projections");
  }
  assert.ok(results.today.legacy.indexOf(results.today["service.desc"].actual[0]) >= 25);
  writeFileSync(".tmp/order-sequences.json", JSON.stringify(results, null, 2));
  return views;
}
async function reject(promise, reason) {
  const response = await promise;
  const body = await response.json();
  if (reason) assert.equal(body?.error, reason);
  else
    assert.ok(
      [401, 403, 404].includes(response.status) ||
        body === null ||
        [
          "unauthorized",
          "access_denied",
          "staff_link_required",
          "filter_unavailable",
          "location_unavailable",
        ].includes(body?.error),
      JSON.stringify([response.status, body?.error]),
    );
  assert.ok(!body?.items);
}

async function security({ a, b }, views) {
  const { first, assigned, second, target } = a;
  const { today, calendar } = ranges;
  const before = await read(first, target, today, "customer.asc");
  const cursor = continuation(before);
  for (const order of ["TIME.asc", "time.ascending", "other.desc", "customer", "customer.desc.xxx"])
    await reject(provider(first, target, today, order), "invalid_query");
  await reject(provider(first, target, { span: 1 }, "time.asc"), "invalid_query");
  await reject(
    provider(first, target, today, "customer.asc", { ...cursor, boundary: null }),
    "invalid_query",
  );
  await reject(
    provider(first, target, today, "customer.asc", { ...cursor, boundary: "invalid" }),
    "invalid_query",
  );
  await reject(
    provider(first, target, today, "customer.asc", { ...cursor, boundary: "0".repeat(64) }),
    "cursor_expired",
  );
  await reject(
    provider(first, target, today, "customer.asc", { ...cursor, after_start: cursor.after_start + 1 }),
    "cursor_expired",
  );
  await reject(provider(first, target, today, "customer.desc", cursor), "cursor_expired");
  await reject(provider(first, target, today, "service.asc", cursor), "cursor_expired");
  await reject(provider(first, target, ranges.attention, "customer.asc", cursor), "cursor_expired");
  await reject(
    provider(first, target, today, "customer.asc", cursor, { location: a.location }),
    "cursor_expired",
  );
  await reject(
    provider(first, target, today, "customer.asc", cursor, { local_day: a.date }),
    "cursor_expired",
  );
  await reject(provider(second, target, today, "customer.asc", cursor), "cursor_expired");
  await reject(provider(b.first, b.target, today, "customer.asc", cursor), "cursor_expired");
  for (const range of [today, calendar]) {
    await reject(provider(b.first, target, range, "time.asc"));
    await reject(provider(first, target, range, "time.asc", {}, { location: b.location }));
    const own = await traverse(assigned, target, range, "customer.desc");
    const assignedIds = new Set(views.calendar.filter((x) => x.staffId === a.staff[0]).map((x) => x.id));
    assert.deepEqual(
      idsOf(own.rows),
      idsOf(
        expected(
          (range.span ? views.calendar : views.today).filter((x) => assignedIds.has(x.id)),
          "customer.desc",
        ),
      ),
    );
  }
  await reject(provider(assigned, target, calendar, "time.asc", {}, { practitioner: a.staff[1] }));
  const cal = continuation(await read(first, target, calendar, "customer.asc"));
  await reject(
    provider(first, target, calendar, "customer.asc", cal, { practitioner: a.staff[1] }),
    "cursor_expired",
  );
  await reject(
    provider(first, target, calendar, "customer.asc", { ...cursor, expected_scope: cal.expected_scope }),
    "cursor_expired",
  );
  const filtered = await traverse(first, target, calendar, "customer.asc", { practitioner: a.staff[1] });
  assert.deepEqual(
    idsOf(filtered.rows),
    idsOf(
      expected(
        views.calendar.filter((x) => x.staffId === a.staff[1]),
        "customer.asc",
      ),
    ),
  );
  console.log(
    "PASS foreign actor, tenant, view, range, section, location, practitioner, own scope, sort and malformed cursor refusals",
  );

  // Restrict a disposable reception membership to the existing read capabilities.
  const member = (u) =>
    uuid(
      sql(
        "select id from reserve.memberships where tenant_id='" +
          uuid(target) +
          "' and user_id='" +
          uuid(u.id) +
          "'",
      ),
    );
  const limited = randomUUID(),
    desk = member(second),
    linked = member(assigned);
  const original = continuation(await read(second, target, today, "customer.asc"));
  sql(`begin isolation level serializable;
 insert into reserve.roles(id,kind,tenant_id,code,display_name) values('${limited}','CUSTOM','${target}','order_test','Synthetic reads');
 insert into reserve.role_permissions values ('${limited}','tenant.read'),('${limited}','appointments.read_all'),('${limited}','calendar.read_all');
 delete from reserve.membership_roles where membership_id='${desk}';
 insert into reserve.membership_roles(membership_id,role_id) values('${desk}','${limited}'),('${linked}','${limited}');
 commit`);
  try {
    await reject(provider(second, target, today, "customer.asc", original), "cursor_expired");
    for (const range of [today, calendar]) {
      for (const dir of ["asc", "desc"]) {
        const order = "customer." + dir;
        const neutral = await traverse(second, target, range, order);
        assert.ok(neutral.rows.every((x) => !("customer" in x)));
        assert.deepEqual(idsOf(neutral.rows), idsOf(range.span ? views.calendar : views.today));
        const partial = await traverse(assigned, target, range, order);
        const mixed = await traverse(assigned, target, range);
        assert.ok(mixed.rows.some((x) => x.customer) && mixed.rows.some((x) => !x.customer));
        assert.deepEqual(partial.rows, expected(mixed.rows, order));
      }
    }
    // Only this invisible label changes, without changing an appointment or any permission.
    const profiles = await Promise.all(
      [today, calendar].map((r) => traverse(second, target, r, "customer.asc")),
    );
    const customer = uuid(
      sql(
        "select customer_id from reserve_internal.booking_participants where tenant_id='" +
          target +
          "' and appointment_id='" +
          uuid(cursor.after_id) +
          "'",
      ),
    );
    const change = (label) =>
      sql(
        "begin isolation level serializable; update reserve_internal.customer_profiles set given_name='" +
          label +
          "' where tenant_id='" +
          target +
          "' and customer_id='" +
          customer +
          "';commit",
      );
    const name = before.items.at(-1).customer;
    assert.ok(["Alex", "Max", "Sam"].includes(name));
    change("Zebra");
    try {
      await reject(provider(first, target, today, "customer.asc", cursor), "cursor_expired");
      assert.deepEqual(
        await Promise.all([today, calendar].map((r) => traverse(second, target, r, "customer.asc"))),
        profiles,
      );
    } finally {
      change(name);
    }
    const limitedCursor = profiles[0].cursors[0];
    sql("insert into reserve.role_permissions values ('" + limited + "','customers.read_all')");
    await reject(provider(second, target, today, "customer.asc", limitedCursor), "cursor_expired");
    console.log(
      "PASS withheld-label mutation left both sequences, projections and every page boundary identical. Visible anchor and permission changes expired.",
    );
  } finally {
    sql(`begin isolation level serializable;
    delete from reserve.membership_roles where role_id='${limited}';
    insert into reserve.membership_roles(membership_id,role_id) select '${desk}',id from reserve.roles where code='reception' and tenant_id is null;
    delete from reserve.role_permissions where role_id='${limited}';
    delete from reserve.roles where id='${limited}';commit`);
  }
}
async function timings({ first, target }, views) {
  const results = {};
  for (const view of ["today", "calendar"]) {
    const samples = {};
    for (let i = 0; i <= 12; i++)
      for (const order of [undefined, "time.asc", "customer.asc", "service.desc"]) {
        const start = performance.now();
        const page = await read(first, target, ranges[view], order);
        const ms = performance.now() - start;
        assert.deepEqual(
          idsOf(page.items),
          idsOf(expected(views[view], order ?? "time.asc").slice(0, 25)),
        );
        if (i) (samples[order ?? "legacy"] ??= []).push(Number(ms.toFixed(2)));
      }
    results[view] = samples;
  }
  writeFileSync(".tmp/order-timings.json", JSON.stringify(results, null, 2));
}

async function verifyFinal({ a, lifecycle, originals }) {
  const { first, target, staff } = a;
  const both = [ranges.today, ranges.calendar];
  const pages = () => Promise.all(both.map((range) => read(first, target, range, "time.asc")));
  const anchors = (await pages()).map(continuation);
  const { after_id: booking, after_start: start_ms } = anchors[0];
  assert.equal(booking, anchors[1].after_id);
  await withFixtureClock(instant("07:00"), async () => {
    const practitioner = staff[4];
    const move = await a.call(first, "named_move_day", {
      target,
      booking,
      expected: 1,
      on_date: day,
      destination: practitioner,
    });
    await lifecycle(a, "move_scheduled_appointment", {
      booking,
      expected: 1,
      service: a.service,
      location: a.location,
      practitioner,
      start_ms,
      review: move.review,
    });
  });
  for (const [i, range] of both.entries())
    await reject(provider(first, target, range, "time.asc", anchors[i]), "cursor_expired");
  console.log("PASS reassigned same-time anchor invalidated both continuations");
  const colour = automaticColour(staff[1]);
  const custom = "#112233";
  assert.notEqual(colour, custom);
  await save(a, 1, { practitioner_colour: custom });
  const before = await pages();
  const retained = before[1].items.find((row) => row.staffId === staff[1]);
  await save(a, 1, { status: "ARCHIVED" });
  const after = await pages();
  for (const i of [0, 1]) {
    assert.equal(before[i].items.find((row) => row.id === retained.id).staffColour, custom);
    const row = after[i].items.find((row) => row.id === retained.id);
    assert.deepEqual([row.staff, row.staffColour], [retained.staff, colour]);
  }
  assert.deepEqual(
    await a.call(first, "commit_creation", { ...originals[0].args, receipt_only: true }),
    originals[0].result,
  );
  console.log(
    "PASS original-key receipt and exact palette after archive in Today and Calendar",
    custom,
    colour,
  );
  await revokeSession(first.access);
  for (const [i, range] of both.entries())
    await reject(provider(first, target, range, "time.asc", continuation(after[i])));
  console.log("PASS revoked session denied on both pages");
}

export async function qualifyOrder(context) {
  await setupOrder(context);
  await withFixtureClock(instant("11:50"), async () => {
    const views = await matrix(context.a);
    await security(context, views);
    await timings(context.a, views);
    await qualifyBrowser(context, day, views, expected);
  });
  await verifyFinal(context);
}
