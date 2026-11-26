import { prepareDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  newUser,
  registerClient,
  authorize,
  approveClient,
  withdrawClient,
  createBusiness,
  rpc,
  sql,
  request,
  revokeSession,
} from "../practitioner-schedules/fixture.mjs";
import { seedAgenda } from "./agenda-fixture.mjs";

const owner = await newUser(),
  user = await newUser(),
  client = await registerClient(),
  sibling = await registerClient();
const manager = await authorize(client, owner.token),
  operator = await authorize(client, user.token),
  wrong = await authorize(sibling, owner.token);
approveClient(client);
try {
  const { target } = await createBusiness(manager),
    other = await createBusiness(operator);
  const day = "2026-03-08",
    origin = Date.parse(day + "T05:00Z"),
    hour = 3600000;
  const f = seedAgenda(sql, target, owner.id, origin + hour, 96, 600000);
  const small = seedAgenda(sql, other.target, user.id, origin + hour, 2);
  f.visits(origin - 600000, 1, 60000, 20);
  f.visits(origin + 25 * hour, 60, 600000, 10);
  const member = randomUUID(),
    custom = randomUUID();
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','calendar','Calendar reviewer')`);
  const changeRole = (r) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${r}')`,
    );
  const permissions = (...codes) =>
    txn(`delete from reserve.role_permissions where role_id='${custom}';
    insert into reserve.role_permissions values ${["tenant.read", ...codes].map((c) => `('${custom}','${c}')`).join(",")}`);
  const read = async (token = manager, patch = {}) => {
    const res = await rpc(token, "calendar_page", {
      target,
      local_day: day,
      span: 1,
      ...patch,
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const tail = (page) => ({
    after_start: page.items.at(-1).start,
    after_id: page.items.at(-1).id,
    expected_scope: page.scope,
  });
  for (const t of [owner.token, wrong])
    assert.equal((await read(t)).error, "access_denied");
  assert.equal(
    (await read(manager, { target: other.target })).error,
    "access_denied",
  );
  for (const patch of [
    { location: small.location },
    { practitioner: small.staff },
    { location: randomUUID() },
  ])
    assert.equal((await read(manager, patch)).error, "filter_unavailable");
  for (const patch of [
    { span: 30 },
    { span: null },
    { after_id: randomUUID() },
  ])
    assert.equal((await read(manager, patch)).error, "invalid_query");
  const first = await read(),
    week = await read(manager, { span: 7 });
  assert.equal(first.until - first.first, 23 * hour);
  assert.equal(week.until - week.first, 167 * hour);
  assert.equal(first.items[0].start, origin - 600000);
  assert.equal(
    (await read(manager, { local_day: "2026-11-01", span: 7 })).boundaries[1] -
      Date.parse("2026-11-01T04:00Z"),
    25 * hour,
  );
  assert.deepEqual(
    Object.keys(first.items[0]).sort(),
    "id start end staff staffId service location locationId revision status confirmation customer"
      .split(" ")
      .sort(),
  );
  let page = week;
  const items = [...page.items];
  while (page.more) {
    page = await read(manager, { span: 7, ...tail(page) });
    items.push(...page.items);
  }
  assert.equal(items.length, 314);
  assert.equal(new Set(items.map((i) => i.id)).size, 314);
  assert.deepEqual(
    items,
    items.toSorted((a, b) => a.start - b.start || a.id.localeCompare(b.id)),
  );
  for (const [i, state] of [
    "CHECKED_IN",
    "IN_PROGRESS",
    "COMPLETED",
    "CANCELLED",
    "NO_SHOW",
  ].entries()) {
    const id = items[i].id;
    if (state === "IN_PROGRESS")
      txn(
        `update reserve_internal.appointments set status='CHECKED_IN',revision=revision+1 where id='${id}'`,
      );
    txn(
      `update reserve_internal.appointments set status='${state}',revision=revision+1 where id='${id}'`,
    );
  }
  assert.equal(new Set((await read()).items.map((i) => i.status)).size, 6);
  assert.equal(
    (await read(manager, { span: 7, ...tail(first) })).error,
    "cursor_expired",
  );
  const zone = (z) =>
    txn(
      `update reserve_internal.tenant_business_settings set timezone='${z}' where tenant_id='${target}'`,
    );
  zone("Pacific/Apia");
  assert.equal((await read(manager, tail(first))).error, "cursor_expired");
  const skipped = await read(manager, { local_day: "2011-12-30" });
  assert.equal(skipped.first, skipped.until);
  zone("America/New_York");
  const sys = (n) => "10000000-0000-4000-8000-00000000000" + n;
  for (const n of [2, 3]) {
    changeRole(sys(n));
    assert.deepEqual((await read(operator)).items, (await read()).items);
  }
  changeRole(sys(4));
  assert.equal((await read(operator)).error, "staff_link_required");
  const decision = await prepareDecision(manager, {
    target,
    staff: f.staff,
    member_user: user.id,
  });
  const link = await (
    await rpc(manager, "establish_staff_link", decision)
  ).json();
  assert.ok(link.link);
  const owns = await read(operator);
  assert.ok(
    owns.items.every((i) => i.staffId === f.staff && i.customer === "Robin"),
  );
  for (const patch of [
    { practitioner: f.otherStaff },
    { location: f.otherLocation },
  ])
    assert.equal((await read(operator, patch)).error, "filter_unavailable");
  changeRole(custom);
  for (const cap of [
    "calendar.read_all",
    "appointments.read_all",
    "customers.read_all",
  ]) {
    permissions(cap);
    assert.equal((await read(operator)).error, "access_denied");
  }
  for (const caps of [
    ["calendar.read_own", "appointments.read_all"],
    ["calendar.read_all", "appointments.read_own"],
  ]) {
    permissions(...caps);
    const narrow = await read(operator);
    assert.ok(
      narrow.items.length &&
        narrow.items.every((i) => i.staffId === f.staff && !("customer" in i)),
    );
  }
  permissions(
    "calendar.read_all",
    "appointments.read_all",
    "customers.read_assigned",
  );
  const mixed = await read(operator);
  assert.ok(mixed.items.some((i) => i.staffId !== f.staff));
  assert.ok(
    mixed.items.every((i) =>
      i.staffId === f.staff ? i.customer === "Robin" : !("customer" in i),
    ),
  );
  assert.equal((await read(operator, tail(owns))).error, "cursor_expired");
  changeRole(sys(4));
  const scenarios = [
    ["small day", operator, { target: other.target }],
    ["small week", operator, { target: other.target, span: 7 }],
    ["dense day", manager, {}],
    ["dense week", manager, { span: 7 }],
    ["week next", manager, { span: 7, ...tail(week) }],
    ["own day", operator, {}],
    ["own week", operator, { span: 7 }],
    ["own next", operator, tail(owns)],
    ["filtered location", manager, { span: 7, location: f.location }],
    ["filtered practitioner", manager, { span: 7, practitioner: f.staff }],
  ];
  for (const [label, t, patch] of scenarios) {
    const samples = [];
    let bytes = 0,
      count = 0;
    for (let i = 0; i < 22; i++) {
      const start = performance.now();
      const res = await rpc(t, "calendar_page", {
        target,
        local_day: day,
        span: 1,
        ...patch,
      });
      const raw = await res.text(),
        elapsed = performance.now() - start;
      count = JSON.parse(raw).items.length;
      assert.ok(count > 0 && count <= 25);
      bytes = Buffer.byteLength(raw);
      if (i >= 2) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    console.log(
      "Calendar benchmark",
      JSON.stringify({
        label,
        count,
        bytes,
        samples: 20,
        p50: +samples[9].toFixed(2),
        p95: +samples[18].toFixed(2),
      }),
    );
  }
  const claims = JSON.parse(Buffer.from(manager.split(".")[1], "base64url"));
  const plan =
    sql(`begin;set local role authenticated;set local request.jwt.claims='${JSON.stringify(claims).replaceAll("'", "''")}';
    explain(analyze,buffers,format json) select public.reserve_calendar_page('${target}','${day}',7);rollback`);
  console.log("Authenticated Calendar RPC plan", plan);
  sql("analyze reserve_internal.appointments");
  for (const scope of [
    "",
    `and staff_id='${f.staff}'`,
    `and location_id='${f.location}'`,
  ]) {
    console.log(
      "Calendar ordered range plan",
      sql(`explain(analyze,buffers) select id,start_ms from reserve_internal.appointments where tenant_id='${target}'
      and start_ms>${week.first - 604800000} and start_ms<${week.until} and service_end_ms>${week.first} ${scope} order by start_ms,id limit 26`),
    );
  }
  txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
  assert.equal((await read(operator)).error, "access_denied");
  txn(`update reserve.memberships set status='ACTIVE' where id='${member}'`);
  assert.equal((await read(operator)).error, "staff_link_required");
  withdrawClient(client);
  assert.equal((await read()).error, "access_denied");
  approveClient(client);
  const fresh = await authorize(client, owner.token);
  await revokeSession(fresh);
  assert.equal((await read(fresh)).error, "access_denied");
  assert.equal(
    (
      await request(
        "/auth/v1/user/oauth/grants?client_id=" + client.client_id,
        {
          method: "DELETE",
          headers: { Authorization: "Bearer " + owner.token },
        },
      )
    ).status,
    204,
  );
  assert.equal((await read()).error, "access_denied");
  console.log(
    "PASS Calendar scopes, minimal disclosure, dimensions, lifecycle, current authority, pagination, service overlap and timezone transitions",
  );
} finally {
  withdrawClient(client);
}
