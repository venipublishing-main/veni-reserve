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
  revokeSession,
  request,
} from "../practitioner-schedules/fixture.mjs";
import { seedAgenda } from "./agenda-fixture.mjs";

const owner = await newUser(),
  worker = await newUser(),
  client = await registerClient(),
  sibling = await registerClient();
const mgr = await authorize(client, owner.token),
  staffToken = await authorize(client, worker.token),
  wrong = await authorize(sibling, owner.token);
approveClient(client);
try {
  const { target } = await createBusiness(mgr),
    foreign = await createBusiness(staffToken);
  const f = seedAgenda(
    sql,
    target,
    owner.id,
    Date.parse("2026-11-20T16:00Z"),
    12,
  );
  seedAgenda(sql, foreign.target, worker.id, Date.now(), 1);
  const id = sql(
    `select id from reserve_internal.appointments where tenant_id='${target}' and staff_id='${f.staff}' order by start_ms limit 1`,
  );
  const otherId = sql(
    `select id from reserve_internal.appointments where tenant_id='${foreign.target}' limit 1`,
  );
  const member = randomUUID(),
    custom = randomUUID();
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${worker.id}','ACTIVE');
 insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','detail','Detail operator')`);
  const role = (n) => "10000000-0000-4000-8000-00000000000" + n;
  const assign = (r) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${r}')`,
    );
  const caps = (...list) =>
    txn(
      `delete from reserve.role_permissions where role_id='${custom}';insert into reserve.role_permissions values ${list.map((c) => `('${custom}','${c}')`).join(",")}`,
    );
  const read = async (t = mgr, patch = {}) => {
    const res = await rpc(t, "appointment_detail", {
      target,
      booking: id,
      ...patch,
    });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  };
  const denied = { error: "access_denied" },
    absent = { error: "appointment_unavailable" };
  for (const t of [wrong, owner.token]) assert.deepEqual(await read(t), denied);
  for (const booking of [otherId, randomUUID()])
    assert.deepEqual(await read(mgr, { booking }), absent);
  const fields =
    "reference revision timezone start end service practitioner location duration before after status confirmation source participant history more noShowEligible noShowGrace"
      .split(" ")
      .sort();
  const core = await read();
  assert.deepEqual(Object.keys(core).sort(), fields);
  assert.equal(core.source, "ADMIN");
  assert.equal(core.participant, "Robin");
  const revise = (s) =>
    txn(
      `update reserve_internal.appointments set ${s},revision=revision+1 where id='${id}'`,
    );
  // Synthetic catalogue rename is independent of the already committed revision.
  txn(
    `update reserve_internal.services set name='Updated catalogue',duration_minutes=55,revision=revision+1 where tenant_id='${target}'`,
  );
  assert.deepEqual(await read(), core);
  for (let i = 0; i < 24; i++)
    revise("confirmation='" + (i % 2 ? "PENDING" : "CONFIRMED") + "'");
  const first = await read(),
    revision = first.revision;
  assert.equal(first.history.length, 10);
  assert.equal(first.more, true);
  const next = await read(mgr, {
      after_revision: 10,
      expected_revision: revision,
    }),
    last = await read(mgr, { after_revision: 20, expected_revision: revision });
  const events = [...first.history, ...next.history, ...last.history];
  assert.equal(last.more, false);
  assert.deepEqual(
    events.map((e) => e.revision),
    Array.from({ length: 25 }, (_, i) => i + 1),
  );
  assert.equal(
    Date.parse(events[0].time),
    Number(
      sql(
        `select floor(extract(epoch from occurred_at)*1000) from reserve_internal.appointment_history where appointment_id='${id}' and revision=1`,
      ),
    ),
  );
  assert.deepEqual(Object.keys(events[0]).sort(), [
    "actions",
    "confirmation",
    "revision",
    "status",
    "time",
  ]);
  revise("confirmation='DECLINED'");
  assert.deepEqual(
    await read(mgr, { after_revision: 10, expected_revision: revision }),
    { error: "detail_changed" },
  );
  for (const n of [2, 3]) {
    assign(role(n));
    const d = await read(staffToken);
    assert.equal(d.reference, core.reference);
    assert.equal(d.participant, "Robin");
    assert.equal(!!d.history, n === 2);
  }
  assign(role(4));
  assert.deepEqual(await read(staffToken), absent);
  const decision = await prepareDecision(mgr, {
    target,
    staff: f.staff,
    member_user: worker.id,
  });
  const l = await (await rpc(mgr, "establish_staff_link", decision)).json();
  assert.ok(l.link);
  assert.equal((await read(staffToken)).participant, "Robin");
  assign(custom);
  caps("tenant.read", "calendar.read_all");
  assert.deepEqual(await read(staffToken), denied);
  caps("appointments.read_all");
  assert.deepEqual(await read(staffToken), denied);
  assert.equal(
    (await rpc(staffToken, "operator_appointment", { target, booking: id }))
      .status,
    403,
  );
  caps("tenant.read", "appointments.read_all");
  const minimal = await read(staffToken);
  assert.equal(minimal.reference, core.reference);
  assert.ok(!("history" in minimal || "participant" in minimal));
  assert.deepEqual(
    await (await rpc(staffToken, "calendar_page", { target })).json(),
    denied,
  );
  caps(
    "tenant.read",
    "appointments.read_all",
    "customers.read_assigned",
    "reports.view",
    "reports.view_value",
    "billing.read",
  );
  assert.equal((await read(staffToken)).participant, "Robin");
  assert.ok(!("price_minor_units" in (await read(staffToken))));
  const second = sql(
    `select id from reserve_internal.appointments where tenant_id='${target}' and staff_id='${f.otherStaff}' limit 1`,
  );
  assert.ok(!("participant" in (await read(staffToken, { booking: second }))));
  caps("tenant.read", "appointments.read_own", "audit.read");
  assert.ok((await read(staffToken)).history.length);
  assert.deepEqual(await read(staffToken, { booking: second }), absent);
  // Move away from the fixture's occupied time before assigning the other practitioner.
  revise(
    `staff_id='${f.otherStaff}',staff_name='Mira Lane',start_ms=start_ms+604800000`,
  );
  assert.deepEqual(await read(staffToken), absent);
  revise(`staff_id='${f.staff}',staff_name='Alex Vale'`);
  const planClaims = JSON.stringify(
    JSON.parse(Buffer.from(mgr.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  function privateDetail(token, booking) {
    const claims = JSON.stringify(
      JSON.parse(Buffer.from(token.split(".")[1], "base64url")),
    ).replaceAll("'", "''");
    return JSON.parse(
      sql(
        `begin;set local role authenticated;set local request.jwt.claims='${claims}';select reserve_internal.appointment_detail('${target}','${booking}',null,null);rollback`,
      ),
    );
  }
  assert.deepEqual(privateDetail(staffToken, otherId), absent);
  assert.deepEqual(privateDetail(wrong, id), denied);
  assert.deepEqual(privateDetail(mgr, id), await read());
  for (const [name, token, params] of [
    ["all first", mgr, {}],
    [
      "all history",
      mgr,
      { after_revision: 10, expected_revision: (await read()).revision },
    ],
    ["own first", staffToken, {}],
    [
      "own history",
      staffToken,
      { after_revision: 10, expected_revision: (await read()).revision },
    ],
  ]) {
    const times = [];
    let bytes;
    for (let i = 0; i < 22; i++) {
      const start = performance.now();
      const res = await rpc(token, "appointment_detail", {
        target,
        booking: id,
        ...params,
      });
      const raw = await res.text();
      const elapsed = performance.now() - start;
      assert.equal(JSON.parse(raw).history.length, 10);
      if (i >= 2) times.push(elapsed);
      bytes = Buffer.byteLength(raw);
    }
    times.sort((a, b) => a - b);
    console.log(
      "Detail benchmark",
      JSON.stringify({
        name,
        bytes,
        p50: +times[9].toFixed(2),
        p95: +times[18].toFixed(2),
        samples: 20,
      }),
    );
  }
  console.log(
    "Authenticated detail/history plan",
    sql(
      `begin;set local role authenticated;set local request.jwt.claims='${planClaims}';explain(analyze,buffers) select public.reserve_appointment_detail('${target}','${id}',10,${(await read()).revision});rollback`,
    ),
  );
  console.log(
    "Ordered history scan",
    sql(
      `explain(analyze,buffers) select revision,actions,occurred_at from reserve_internal.appointment_history where tenant_id='${target}' and appointment_id='${id}' and revision>10 order by revision limit 11`,
    ),
  );
  const ids = sql(
    `select id from reserve_internal.appointments where tenant_id='${target}' and id<>'${id}' limit 6`,
  ).split(/\r?\n/);
  for (const [i, status] of [
    "SCHEDULED",
    "CHECKED_IN",
    "IN_PROGRESS",
    "COMPLETED",
    "CANCELLED",
    "NO_SHOW",
  ].entries()) {
    const change = (v) =>
      txn(
        `update reserve_internal.appointments set status='${v}',revision=revision+1 where id='${ids[i]}'`,
      );
    if (status === "IN_PROGRESS") change("CHECKED_IN");
    if (status !== "SCHEDULED") change(status);
    const d=await read(mgr,{booking:ids[i]});
    assert.equal(d.status,status);
    assert.equal(d.history.at(-1).status,status);

  }
  revise("confirmation='NOT_REQUIRED'");
  assert.equal((await read()).confirmation,"NOT_REQUIRED");
  txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
  assert.deepEqual(await read(staffToken), denied);
  txn(`update reserve.memberships set status='ACTIVE' where id='${member}'`);
  assert.deepEqual(await read(staffToken), absent);
  for (const state of ["SUSPENDED", "ARCHIVED"]) {
    txn(`update reserve.tenants set status='${state}' where id='${target}'`);
    assert.deepEqual(await read(), denied);
  }
  txn(`update reserve.tenants set status='ACTIVE' where id='${target}'`);
  withdrawClient(client);
  assert.deepEqual(await read(), denied);
  approveClient(client);
  const fresh = await authorize(client, owner.token);
  await revokeSession(fresh);
  assert.deepEqual(await read(fresh), denied);
  await request("/auth/v1/user/oauth/grants?client_id=" + client.client_id, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + owner.token },
  });
  assert.deepEqual(await read(), denied);
  console.log(
    "PASS detail permissions, independent history/customer disclosure, historical catalogue, reassignment, tenant lifecycle, withdrawal and pagination",
  );
} finally {
  withdrawClient(client);
}
