import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  approveClient,
  authorize,
  createBusiness,
  newUser,
  registerClient,
  request,
  revokeSession,
  rpc,
  sql,
  withdrawClient,
} from "../practitioner-schedules/fixture.mjs";
import { seedAgenda } from "./agenda-fixture.mjs";

const client = await registerClient(),
  sibling = await registerClient();
const owner = await newUser(),
  other = await newUser(),
  worker = await newUser();
const token = await authorize(client, owner.token),
  peer = await authorize(client, other.token),
  staffToken = await authorize(client, worker.token);
const wrong = await authorize(sibling, owner.token);
const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
const result = async (t, name, args) => {
  const res = await rpc(t, name, args);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
};
approveClient(client);
try {
  const { target } = await createBusiness(token),
    foreign = await createBusiness(peer);
  // Materialize the worker's Reserve user via the normal authenticated bootstrap.
  await createBusiness(staffToken);
  const day = "2026-03-08",
    first = Date.parse(day + "T05:00Z"),
    until = first + 23 * 3600000;
  const read = (t = token, patch = {}) =>
    result(t, "today_agenda", { target, local_day: day, ...patch });
  const link = async (t, user, staff, options = {}) => {
    const args = { target, staff, member_user: user };
    if (options.revoke_link)
      return result(t, "set_staff_user_link", { ...args, ...options });
    const decision = { ...args, decision_key: randomUUID() };
    const prepared = await result(t, "prepare_staff_link", decision);
    return prepared.error
      ? prepared
      : result(t, "establish_staff_link", {
          ...args,
          creation_key: prepared.creation_key,
        });
  };
  assert.deepEqual(await read(), { error: "access_denied" });
  const f = seedAgenda(sql, target, owner.id, first + 3600000, 96, 600000);
  f.visits(first - 7200000, 1, 60000, 120); // Ends exactly at the first midnight.
  txn(
    `update reserve_internal.appointments set status='CANCELLED',revision=2 where tenant_id='${target}' and service_end_ms=${first}`,
  );
  f.visits(first - 600000, 1, 60000, 20); // Crosses local midnight.
  f.visits(until, 1, 60000, 10); // Starts at next midnight.
  const id = randomUUID(),
    custom = randomUUID();
  const role = (n) => "10000000-0000-4000-8000-00000000000" + n;
  txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${id}','${target}','${worker.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','daily','Daily operator');
    insert into reserve.role_permissions values('${custom}','tenant.read'),('${custom}','appointments.read_all')`);
  function setRole(r) {
    txn(
      `delete from reserve.membership_roles where membership_id='${id}';insert into reserve.membership_roles values('${id}','${r}')`,
    );
  }
  const foreignLocation = randomUUID();
  txn(
    `insert into reserve_internal.locations(id,tenant_id,name,kind,revision) values('${foreignLocation}','${foreign.target}','Foreign location','PHYSICAL',1)`,
  );
  assert.deepEqual(await read(token, { location: foreignLocation }), {
    error: "location_unavailable",
  });
  const firstPage = await read();
  assert.equal(firstPage.first, first);
  assert.equal(firstPage.until, until);
  assert.equal(firstPage.items.length, 25);
  assert.equal(firstPage.more, true);
  assert.equal(firstPage.items[0].start, first - 600000);
  const all = [...firstPage.items];
  let page = firstPage;
  while (page.more) {
    const previous = page.items.at(-1);
    page = await read(token, {
      after_start: previous.start,
      after_id: previous.id,
    });
    all.push(...page.items);
  }
  assert.equal(all.length, 194);
  assert.equal(new Set(all.map((r) => r.id)).size, 194);
  assert.deepEqual(
    all.map((r) => [r.start, r.id]),
    all
      .map((r) => [r.start, r.id])
      .sort((a, b) => a[0] - b[0] || a[1].localeCompare(b[1])),
  );
  assert.deepEqual(
    Object.keys(all[0]).sort(),
    [
      "id",
      "revision",
      "start",
      "end",
      "service",
      "location",
      "locationId",
      "staff",
      "status",
      "confirmation",
      "customer",
      ...(sql(`select reserve_internal.no_show_due(${all[0].start},15)`) === "t" ? ["potentialNoShow"] : []),
    ].sort(),
  );
  assert.ok(
    all.every(
      (r) => r.customer === "Robin" && r.end > first && r.start < until,
    ),
  );
  const fall = await read(token, { local_day: "2026-11-01" });
  assert.equal(fall.until - fall.first, 25 * 3600000);
  assert.deepEqual(fall.items, []);
  const zone = (z) =>
    txn(
      `update reserve_internal.tenant_business_settings set timezone='${z}' where tenant_id='${target}'`,
    );
  zone("America/Havana");
  const fold = await read(token, { local_day: "2026-11-01" });
  assert.equal(fold.first, Date.parse("2026-11-01T04:00:00Z"));
  assert.equal(fold.until - fold.first, 25 * 3600000);
  zone("Pacific/Apia");
  const skipped = await read(token, { local_day: "2011-12-30" });
  assert.equal(skipped.first, skipped.until);
  assert.deepEqual(skipped.items, []);
  zone("America/New_York");
  assert.ok(
    (await read(token, { location: f.location })).items.every(
      (r) => r.locationId === f.location,
    ),
  );
  assert.deepEqual(await read(token, { location: randomUUID() }), {
    error: "location_unavailable",
  });
  assert.equal(
    sql(
      "select has_table_privilege('authenticated','reserve_internal.staff_user_links','SELECT,INSERT,UPDATE,DELETE') or has_function_privilege('anon','public.reserve_today_agenda(uuid,date,uuid,text,bigint,uuid)','execute') or has_function_privilege('service_role','public.reserve_set_staff_user_link(uuid,uuid,uuid,boolean,uuid)','execute')",
    ),
    "f",
  );
  assert.deepEqual(await read(peer), { error: "access_denied" });
  assert.deepEqual(await read(token, { target: foreign.target }), {
    error: "access_denied",
  });
  for (const value of [owner.token, wrong])
    assert.deepEqual(await read(value), { error: "access_denied" });
  console.log(
    "PASS bounded high-volume agenda, equal starts, half-open midnight, DST, empty date, location and cross-product isolation",
  );
  setRole(role(4));
  assert.deepEqual(await read(staffToken), { error: "staff_link_required" });
  assert.deepEqual(await link(staffToken, worker.id, f.staff), {
    error: "access_denied",
  });
  assert.deepEqual(await link(token, owner.id, f.staff), {
    error: "access_denied",
  });
  assert.deepEqual(await link(token, other.id, f.staff), {
    error: "link_conflict",
  });
  assert.deepEqual(await link(token, worker.id, foreign.practitioner), {
    error: "link_conflict",
  });
  const attempts = await Promise.all([
    link(token, worker.id, f.staff),
    link(token, worker.id, f.staff),
  ]);
  const established = attempts.find((a) => a.link);
  assert.ok(established);
  assert.equal(attempts.filter((a) => a.error === "link_conflict").length, 1);
  assert.deepEqual(await link(token, worker.id, f.otherStaff), {
    error: "link_conflict",
  });
  assert.ok(
    (await read(staffToken)).items.every(
      (r) => r.staff === "Alex Vale" && r.customer === "Robin",
    ),
  );
  assert.deepEqual(await read(staffToken, { location: f.otherLocation }), {
    error: "location_unavailable",
  });
  txn(
    `update reserve_internal.staff_members set status='INACTIVE' where id='${f.staff}'`,
  );
  assert.deepEqual(await read(staffToken), { error: "staff_link_required" });
  txn(
    `update reserve_internal.staff_members set status='ACTIVE' where id='${f.staff}'`,
  );
  setRole(custom);
  assert.ok((await read(staffToken)).items.every((r) => !("customer" in r)));
  txn(
    `insert into reserve.role_permissions values('${custom}','customers.read_assigned')`,
  );
  assert.ok(
    (await read(staffToken)).items.every((r) =>
      r.staff === "Alex Vale" ? r.customer === "Robin" : !("customer" in r),
    ),
  );
  setRole(role(3));
  assert.deepEqual((await read(staffToken)).items, firstPage.items);
  assert.deepEqual(await link(staffToken, owner.id, f.otherStaff), {
    error: "access_denied",
  });
  setRole(role(2));
  assert.deepEqual((await read(staffToken)).items, firstPage.items);
  assert.ok((await link(staffToken, owner.id, f.otherStaff)).link);
  setRole(role(4));
  assert.deepEqual(
    await link(token, worker.id, f.staff, {
      revoke_link: true,
      expected_link: randomUUID(),
    }),
    { error: "link_conflict" },
  );
  assert.equal(
    (
      await link(token, worker.id, f.staff, {
        revoke_link: true,
        expected_link: established.link,
      })
    ).revoked,
    true,
  );
  assert.deepEqual(await read(staffToken), { error: "staff_link_required" });
  assert.equal(
    sql(
      `select count(*) from reserve_internal.staff_user_links where id='${established.link}' and established_by='${owner.id}' and revoked_by=established_by`,
    ),
    "1",
  );
  console.log(
    "PASS system and custom roles, independent customer permissions, explicit assignment lifecycle and retained attribution",
  );

  const statuses = [
    "CHECKED_IN",
    "IN_PROGRESS",
    "COMPLETED",
    "CANCELLED",
    "NO_SHOW",
  ];
  for (const [i, state] of statuses.entries()) {
    const a = all[i];
    if (state === "IN_PROGRESS")
      txn(
        `update reserve_internal.appointments set status='CHECKED_IN',revision=revision+1 where id='${a.id}'`,
      );
    txn(
      `update reserve_internal.appointments set status='${state}',revision=revision+1 where id='${a.id}'`,
    );
  }
  const revised = await read();
  assert.equal(new Set(revised.items.map((r) => r.status)).size, 6);
  assert.equal(revised.items[1].revision, 3);
  assert.ok(
    (await read(token, { section: "attention" })).items.every((r) =>
      ["SCHEDULED", "CHECKED_IN"].includes(r.status),
    ),
  );
  const futureDay = new Date(Date.now() + 28 * 86400000)
    .toISOString()
    .slice(0, 10);
  const futureStart = Date.parse(futureDay + "T17:00:00Z");
  f.visits(futureStart, 3, 3600000, 30);
  txn(
    `update reserve_internal.appointments set status='CANCELLED',revision=2 where tenant_id='${target}' and staff_id='${f.staff}' and start_ms=${futureStart}`,
  );
  const upcoming = await read(token, {
    section: "upcoming",
    local_day: futureDay,
  });
  assert.equal(upcoming.items.length, 5);
  assert.ok(
    upcoming.items.every(
      (r) => r.status === "SCHEDULED" && r.start >= futureStart,
    ),
  );
  const attention = await read(token, {
    section: "attention",
    local_day: futureDay,
  });
  assert.equal(attention.items.length, 1);
  assert.equal(attention.items[0].confirmation, "DECLINED");

  // Measure the actual RPC with its RLS, then inspect the bounded ordered index path separately.
  const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url"));
  const fullPlan = sql(`begin;set local role authenticated;
    set local request.jwt.claims='${JSON.stringify(claims).replaceAll("'", "''")}';
    explain(analyze,buffers,format json) select public.reserve_today_agenda('${target}','${day}');rollback`);
  console.log(
    "Authenticated RPC plan",
    JSON.stringify(JSON.parse(fullPlan)[0]),
  );
  sql("analyze reserve_internal.appointments");
  const rangePlan =
    sql(`explain(analyze,buffers) select id,start_ms from reserve_internal.appointments
    where tenant_id='${target}' and start_ms>${first - 604800000} and start_ms<${until} and service_end_ms>${first}
    order by start_ms,id limit 26`);
  assert.match(rangePlan, /Limit/);
  console.log("Ordered appointment range plan", rangePlan);
  const samples = [];
  let bytes = 0;
  for (let i = 0; i < 33; i++) {
    const begin = performance.now();
    const res = await rpc(token, "today_agenda", { target, local_day: day });
    const raw = await res.text();
    assert.equal(JSON.parse(raw).items.length, 25);
    if (i >= 3) samples.push(performance.now() - begin);
    bytes = Buffer.byteLength(raw);
  }
  samples.sort((a, b) => a - b);
  console.log(
    "Agenda HTTP benchmark",
    JSON.stringify({
      authorized: all.length,
      page: 25,
      samples: 30,
      p50_ms: +samples[14].toFixed(2),
      p95_ms: +samples[28].toFixed(2),
      bytes,
    }),
  );
  for (const status of ["SUSPENDED", "ARCHIVED"]) {
    txn(`update reserve.tenants set status='${status}' where id='${target}'`);
    assert.deepEqual(await read(), { error: "access_denied" });
  }
  txn(`update reserve.tenants set status='ACTIVE' where id='${target}'`);
  setRole(role(3));
  txn(`update reserve.memberships set status='REVOKED' where id='${id}'`);
  assert.deepEqual(await read(staffToken), { error: "access_denied" });
  withdrawClient(client);
  assert.deepEqual(await read(), { error: "access_denied" });
  approveClient(client);
  const fresh = await authorize(client, owner.token);
  await revokeSession(fresh);
  assert.deepEqual(await read(fresh), { error: "access_denied" });
  const revoked = await request(
    "/auth/v1/user/oauth/grants?client_id=" + client.client_id,
    { method: "DELETE", headers: { Authorization: "Bearer " + owner.token } },
  );
  assert.equal(revoked.status, 204);
  assert.deepEqual(await read(), { error: "access_denied" });
  console.log(
    "PASS six lifecycle states, revision, separate confirmation, revoked membership, client, consent and session",
  );
} finally {
  withdrawClient(client);
}
