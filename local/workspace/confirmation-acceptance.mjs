import { verifyNoShow } from "./no-show-acceptance.mjs";
import { verifyCancellation } from "./cancellation-acceptance.mjs";
import { verifyCompletion } from "./completion-acceptance.mjs";
import { verifyStartService } from "./start-service-acceptance.mjs";
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";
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
import { prepareDecision } from "./staff-decision-fixture.mjs";
const noShow = process.argv.includes("--no-show");
const cancel = process.argv.includes("--cancel");
const permission = cancel
  ? "appointments.cancel_all"
  : "appointments.update_all";
const complete = process.argv.includes("--complete-service");
const startService = process.argv.includes("--start-service");
const checkIn = process.argv.includes("--check-in");
const lifecycle = noShow || cancel || complete || startService || checkIn;
const [command, intended, display, initial] = noShow
  ? ["mark_no_show", "NO_SHOW", "No-show", 1]
  : cancel
    ? ["cancel_scheduled_appointment", "CANCELLED", "Cancellation", 1]
    : complete
      ? ["complete_service_appointment", "COMPLETED", "Completion", 3]
      : startService
        ? ["start_service_appointment", "IN_PROGRESS", "Start service", 2]
        : checkIn
          ? ["check_in_appointment", "CHECKED_IN", "Check-in", 1]
          : ["confirm_pending_appointment", "CONFIRMED", "Confirmation", 1];
const delegate = cancel
  ? "cancel_operator_appointment"
  : lifecycle
    ? "transition_operator_appointment"
    : "confirm_operator_appointment";
const owner = await newUser(),
  user = await newUser(),
  client = await registerClient();
const token = await authorize(client, owner.token),
  peer = await authorize(client, user.token);
approveClient(client);
try {
  const { target } = await createBusiness(token),
    foreign = (await createBusiness(peer)).target;
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const f = seedAgenda(
    sql,
    target,
    owner.id,
    Date.now() - (noShow ? 30 * 86400000 : 0),
    108,
  );
  seedAgenda(sql, foreign, user.id, Date.now(), 1);
  const member = randomUUID(),
    role = randomUUID();
  txn(`insert into reserve_internal.operator_booking_gates(tenant_id) values('${target}');
 insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
 insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${target}','CUSTOM','confirmation','Confirmation reader')`);
  const appoint = sql(
    `select id from reserve_internal.appointments where tenant_id='${target}' and staff_id='${f.staff}' and confirmation='PENDING' order by start_ms`,
  ).split(/\r?\n/);
  if (startService || complete)
    txn(
      `update reserve_internal.appointments set status='CHECKED_IN',revision=2 where tenant_id='${target}' and staff_id='${f.staff}'`,
    );
  if (complete)
    txn(
      `update reserve_internal.appointments set status='IN_PROGRESS',revision=3 where tenant_id='${target}' and staff_id='${f.staff}'`,
    );
  const args = (booking = appoint[0], expected = initial) => ({
    target,
    booking,
    expected,
    ...(cancel ? { reason: "CUSTOMER_REQUEST" } : {}),
    request_key: randomUUID(),
  });
  const decision = args();
  async function invoke(who, input, receipt_only = false, name = command) {
    for (let i = 0; i < 4; i++) {
      const r = await rpc(who, name, {
        ...input,
        receipt_only,
      });
      const body = await r.json();
      if (body.code === "40001" || body.code === "40P01") continue;
      return { status: r.status, body };
    }
    throw Error("Repeated transaction conflicts");
  }
  const row = (id) =>
    JSON.parse(
      sql(
        `select to_jsonb(a) from reserve_internal.appointments a where id='${id}'`,
      ),
    );
  function evidence(id) {
    return sql(
      `select jsonb_build_array((select to_jsonb(a) from reserve_internal.appointments a where id='${id}'),(select jsonb_agg(to_jsonb(h) order by revision) from reserve_internal.appointment_history h where appointment_id='${id}'),(select jsonb_agg(to_jsonb(r) order by revision) from reserve_internal.appointment_mutation_receipts r where appointment_id='${id}'),(select jsonb_agg(to_jsonb(o) order by revision) from reserve_internal.appointment_outbox o where appointment_id='${id}'),(select to_jsonb(p) from reserve_internal.booking_participants p where appointment_id='${id}'))`,
    );
  }
  const assign = (id) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${id}')`,
    );
  const caps = (...codes) =>
    txn(
      `delete from reserve.role_permissions where role_id='${role}';insert into reserve.role_permissions values ${codes.map((c) => `('${role}','${c}')`).join(",")}`,
    );
  assign(role);
  caps("appointments.read_all", permission);
  const legacy = cancel
    ? decision
    : {
        ...decision,
        [lifecycle ? "new_status" : "new_confirmation"]: intended,
      };
  assert.equal((await rpc(peer, delegate, legacy)).status, 403);
  assert.equal((await invoke(peer, decision)).status, 403);
  const claims = JSON.stringify(
    JSON.parse(Buffer.from(peer.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  for (const suffix of [delegate, command]) {
    const last = cancel
      ? suffix === delegate
        ? "'CUSTOMER_REQUEST'"
        : "'CUSTOMER_REQUEST',false"
      : suffix === delegate
        ? "'" + intended + "'"
        : "false";
    // Catch only the documented denial. Unexpected success or any other SQL error fails the test.
    sql(`begin isolation level serializable;set local role authenticated;set local request.jwt.claims='${claims}';
   do $$begin perform reserve_internal.${suffix}('${target}','${decision.booking}',1,'${decision.request_key}',${last});raise exception 'Expected denial';exception when sqlstate 'PT403' then null;end$$;rollback`);
  }
  assert.equal(
    sql(
      "select has_function_privilege('authenticated','reserve_internal.change_appointment(uuid,uuid,integer,uuid,text,uuid,uuid,bigint,text,uuid,text)','execute')",
    ),
    "f",
  );
  for (const capability of [
    "appointments.read_all",
    permission,
    "appointments.read_own",
  ]) {
    caps("tenant.read", capability);
    assert.equal((await invoke(peer, decision)).status, 403);
  }
  if (noShow) {
    caps("tenant.read", "appointments.read_all", "appointments.cancel_all");
    assert.equal((await invoke(peer, decision)).status, 403);
    assert.equal((await rpc(peer, delegate, legacy)).status, 403);
  }
  if (cancel) {
    caps("tenant.read", "appointments.read_all", "appointments.update_all");
    assert.equal((await invoke(peer, decision)).status, 403);
    assert.equal((await rpc(peer, delegate, legacy)).status, 403);
  }
  const link = await prepareDecision(token, {
    target,
    staff: f.staff,
    member_user: user.id,
  });
  assert.ok(
    (await (await rpc(token, "establish_staff_link", link)).json()).link,
  );
  assign("10000000-0000-4000-8000-000000000004");
  assert.ok(
    (
      await (
        await rpc(peer, "appointment_detail", {
          target,
          booking: decision.booking,
        })
      ).json()
    ).reference,
  );
  assert.equal((await invoke(peer, decision)).status, 403);
  const foreignId = sql(
    `select id from reserve_internal.appointments where tenant_id='${foreign}' limit 1`,
  );
  for (const id of [foreignId, randomUUID()])
    assert.equal(
      (await invoke(token, args(id))).body.message,
      "subject_unavailable",
    );
  const before = JSON.parse(evidence(decision.booking));
  async function activeCapacity() {
    const start = Number(before[0].start_ms);
    return (
      await (
        await rpc(token, "read_appointment_occupancy", {
          target,
          practitioner: f.staff,
          from_ms: start,
          until_ms: start + 1,
        })
      ).json()
    ).count;
  }
  if (complete || cancel || noShow) assert.equal(await activeCapacity(), 1);
  for (const table of [
    "appointment_history",
    "appointment_mutation_receipts",
    "appointment_outbox",
  ]) {
    sql(`create function reserve_internal.m65_abort() returns trigger language plpgsql as $$begin raise exception 'abort fixture';end$$;
   create trigger m65_abort before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.m65_abort()`);
    try {
      assert.equal((await invoke(token, decision)).status, 503);
      assert.deepEqual(JSON.parse(evidence(decision.booking)), before);
      if (complete || cancel || noShow) assert.equal(await activeCapacity(), 1);
      assert.deepEqual((await invoke(token, decision, true)).body, {
        recorded: false,
      });
    } finally {
      sql(
        `drop trigger m65_abort on reserve_internal.${table};drop function reserve_internal.m65_abort()`,
      );
    }
  }
  const [one, two] = await Promise.all([
    invoke(token, decision),
    invoke(token, decision),
  ]);
  assert.equal(one.status, 200, JSON.stringify(one));
  assert.deepEqual(two, one);
  const [current, history, receipts, outbox, participant] = JSON.parse(
    evidence(decision.booking),
  );
  assert.deepEqual(current, {
    ...before[0],
    ...(lifecycle ? { status: intended } : { confirmation: "CONFIRMED" }),
    revision: initial + 1,
    updated_at: current.updated_at,
    action_source: "ADMIN",
    actor_user_id: owner.id,
  });
  assert.deepEqual(participant, before[4]);
  if (complete || cancel || noShow) assert.equal(await activeCapacity(), 0);
  assert.equal(history.length, initial + 1);
  assert.deepEqual(
    history.at(-1).actions,
    cancel ? ["status", "cancelled"] : [lifecycle ? "status" : "confirmation"],
  );
  assert.equal(history.at(-1).actor_user_id, owner.id);
  assert.ok(Date.parse(history.at(-1).occurred_at));
  if (noShow) {
    assert.equal(history.at(-1).occurred_at, current.updated_at);
    assert.equal(outbox[0].created_at, current.updated_at);
    assert.equal(receipts[0].actor_user_id, owner.id);
  }
  assert.equal(receipts.length, 1);
  if (cancel) assert.equal(receipts[0].reason, decision.reason);
  assert.equal(receipts[0].request_key, decision.request_key);
  assert.equal(outbox.length, 1);
  assert.equal(
    outbox[0].event_type,
    cancel
      ? "appointment.cancelled"
      : lifecycle
        ? "appointment.status_changed"
        : "appointment.confirmation_changed",
  );
  assert.equal(outbox[0].processing_state, "PENDING");
  assert.deepEqual((await invoke(token, decision, true)).body, one.body);
  for (const lookup of [false, true])
    assert.equal(
      (await invoke(token, { ...decision, expected: initial + 1 }, lookup)).body
        .message,
      "idempotency_conflict",
    );
  assert.equal(
    (await invoke(token, args(decision.booking, initial + 1))).body.message,
    "invalid_state",
  );
  if (!complete && !cancel && !noShow)
    txn(
      `update reserve_internal.appointments set status='${checkIn ? "IN_PROGRESS" : "COMPLETED"}',revision=revision+1 where id='${decision.booking}'`,
    );
  assert.equal(
    (await invoke(token, decision, true)).body.revision,
    initial + 1,
  );
  assert.equal(
    row(decision.booking).revision,
    initial + (complete || cancel || noShow ? 1 : 2),
  );
  let peerReceipt;
  for (const n of [2, 3]) {
    assign("10000000-0000-4000-8000-00000000000" + n);
    const chosen = args(appoint[n]);
    assert.equal((await invoke(peer, chosen)).status, 200);
    peerReceipt = chosen;
    assert.deepEqual((await invoke(token, chosen, true)).body, {
      recorded: false,
    });
  }
  assign(role);
  caps("tenant.read", "appointments.read_all", permission);
  const competing = args(appoint[1]),
    rivals = await Promise.all([
      invoke(token, competing),
      invoke(peer, { ...competing, request_key: randomUUID() }),
    ]);
  assert.deepEqual(rivals.map((r) => r.status).sort(), [200, 409]);
  const times = { commit: [], conflict: [], recovery: [] };
  for (const id of appoint.slice(4)) {
    const input = args(id);
    for (const [kind, op, lookup] of [
      ["commit", input, false],
      ["conflict", args(id), false],
      ["recovery", input, true],
    ]) {
      const start = performance.now(),
        result = await invoke(token, op, lookup);
      times[kind].push(performance.now() - start);
      assert.equal(result.status, kind === "conflict" ? 409 : 200);
    }
  }
  for (const [kind, observed] of Object.entries(times)) {
    const ms = observed.slice(2).sort((a, b) => a - b);
    console.log(
      display + " benchmark",
      JSON.stringify({
        kind,
        warmups: 2,
        samples: ms.length,
        worst: +ms.at(-1).toFixed(2),
        p50: +ms[Math.ceil(ms.length * 0.5) - 1].toFixed(2),
        p95: +ms[Math.ceil(ms.length * 0.95) - 1].toFixed(2),
      }),
    );
  }
  const otherBookings = sql(
    `select id from reserve_internal.appointments where tenant_id='${target}' and staff_id='${f.otherStaff}' and confirmation='PENDING' order by start_ms limit 7`,
  ).split(/\r?\n/);
  const service = randomUUID();
  txn(
    `insert into reserve_internal.services(id,tenant_id,name,duration_minutes,price_display,buffer_before_minutes,buffer_after_minutes,revision) values('${service}','${target}','Second service',20,'HIDDEN',0,0,1)`,
  );
  const cases = [
    ["CANCELLED", "status='CANCELLED'"],
    ["COMPLETED", "status='COMPLETED'"],
    [
      "reassigned",
      `staff_id='${f.staff}',staff_name='Alex Vale',start_ms=start_ms+1209600000`,
    ],
    [
      "service",
      `service_id='${service}',service_name='Second service',duration_minutes=20`,
    ],
    ["CHECKED_IN", "status='CHECKED_IN'"],
    ["IN_PROGRESS", "status='CHECKED_IN'"],
  ];
  if (lifecycle) cases.push(["NO_SHOW", "status='NO_SHOW'"]);
  for (const [i, [kind, set]] of cases.entries()) {
    const id = otherBookings[i],
      old = args(id, 1);
    txn(
      `update reserve_internal.appointments set ${set},revision=revision+1 where id='${id}'`,
    );
    if (kind === "IN_PROGRESS")
      txn(
        `update reserve_internal.appointments set status='IN_PROGRESS',revision=revision+1 where id='${id}'`,
      );
    assert.equal((await invoke(token, old)).body.message, "revision_conflict");
    const now = row(id),
      current = await invoke(token, args(id, now.revision));
    if (
      ((cancel || noShow) && now.status !== "SCHEDULED") ||
      (complete && now.status !== "IN_PROGRESS") ||
      (startService && now.status !== "CHECKED_IN") ||
      ["CANCELLED", "COMPLETED"].includes(kind) ||
      (checkIn && ["CHECKED_IN", "IN_PROGRESS", "NO_SHOW"].includes(kind))
    )
      assert.equal(current.body.message, "invalid_state");
    else {
      assert.equal(current.status, 200);
      assert.equal(row(id).status, lifecycle ? intended : now.status);
    }
  }
  if (checkIn || noShow) {
    for (const confirmation of [
      "DECLINED",
      "CONFIRMED",
      "NOT_REQUIRED",
      "PENDING",
    ]) {
      const id = sql(
        `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and revision=1 limit 1`,
      );
      const original = row(id);
      if (original.confirmation !== confirmation)
        txn(
          `update reserve_internal.appointments set confirmation='${confirmation}',revision=revision+1 where id='${id}'`,
        );
      const current = row(id);
      assert.equal(
        (await invoke(token, args(id, current.revision))).status,
        200,
      );
      assert.equal(row(id).confirmation, confirmation);
    }
    // Two operators reviewed the same pending revision for different operations.
    const input = args(
      sql(
        `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and revision=1 and confirmation='PENDING' limit 1`,
      ),
    );
    const decisions = await Promise.all([
      invoke(token, input),
      invoke(
        peer,
        { ...input, request_key: randomUUID() },
        false,
        "confirm_pending_appointment",
      ),
    ]);
    assert.deepEqual(decisions.map((r) => r.status).sort(), [200, 409]);
    assert.equal(row(input.booking).revision, 2);
    const [, journal, receipts, events] = JSON.parse(evidence(input.booking));
    assert.deepEqual(
      [journal.length, receipts.length, events.length],
      [2, 1, 1],
    );
  }
  if (checkIn) {
    for (const firstCommand of [
      "check_in_appointment",
      "confirm_pending_appointment",
    ]) {
      const secondCommand =
        firstCommand === command ? "confirm_pending_appointment" : command;
      const booking = sql(
        `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and confirmation='PENDING' and revision=1 limit 1`,
      );
      const firstDecision = args(booking);
      assert.equal(
        (await invoke(token, firstDecision, false, firstCommand)).status,
        200,
      );
      assert.deepEqual(
        (await invoke(token, firstDecision, true, secondCommand)).body,
        { recorded: false },
      );
      assert.equal(
        (await invoke(token, args(booking, 2), false, secondCommand)).status,
        200,
      );
      const current = row(booking);
      assert.deepEqual(
        [current.revision, current.status, current.confirmation],
        [3, "CHECKED_IN", "CONFIRMED"],
      );
      assert.equal(
        (await invoke(token, firstDecision, true, firstCommand)).body.revision,
        2,
      );
    }
    const crossLookup = await invoke(
      token,
      decision,
      true,
      "confirm_pending_appointment",
    );
    assert.deepEqual(crossLookup.body, { recorded: false });
    // The general status delegate shares the operation namespace, so M4 must
    // also validate the exact intended status before returning its receipt.
    const wrongIntent = await rpc(token, delegate, {
      ...decision,
      new_status: "IN_PROGRESS",
    });
    assert.equal((await wrongIntent.json()).message, "idempotency_conflict");
  }
  if (noShow)
    await verifyNoShow({
      target,
      token,
      peer,
      invoke,
      args,
      row,
      evidence,
      decision,
    });
  if (cancel)
    await verifyCancellation({
      target,
      token,
      peer,
      invoke,
      args,
      row,
      evidence,
      txn,
      decision,
      caps,
      delegate,
      peerReceipt,
    });
  if (startService)
    await verifyStartService({
      target,
      token,
      peer,
      invoke,
      args,
      txn,
      row,
      evidence,
    });
  if (complete)
    await verifyCompletion({
      target,
      token,
      peer,
      invoke,
      args,
      txn,
      row,
      evidence,
    });
  assert.ok(peerReceipt);
  caps("tenant.read", "appointments.read_all");
  assert.equal((await invoke(peer, peerReceipt, true)).status, 403);
  caps("tenant.read", "appointments.read_all", permission);
  txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
  for (const lookup of [true, false])
    assert.equal((await invoke(peer, peerReceipt, lookup)).status, 403);
  for (const status of ["SUSPENDED", "ARCHIVED"]) {
    txn(`update reserve.tenants set status='${status}' where id='${target}'`);
    for (const lookup of [true, false])
      assert.equal((await invoke(token, decision, lookup)).status, 403);
  }
  txn(`update reserve.tenants set status='ACTIVE' where id='${target}'`);
  withdrawClient(client);
  for (const lookup of [true, false])
    assert.equal((await invoke(token, decision, lookup)).status, 403);
  approveClient(client);
  const fresh = await authorize(client, owner.token);
  await revokeSession(fresh);
  for (const lookup of [true, false])
    assert.equal((await invoke(fresh, decision, lookup)).status, 403);
  await request("/auth/v1/user/oauth/grants?client_id=" + client.client_id, {
    method: "DELETE",
    headers: { Authorization: "Bearer " + owner.token },
  });
  for (const lookup of [true, false])
    assert.equal((await invoke(token, decision, lookup)).status, 403);
  console.log(
    "PASS " +
      display.toLowerCase() +
      " transaction, direct public/private authority, five roles, preserved intervals and terms, competing decisions, exact receipt recovery and atomic rollback at three write boundaries",
  );
} finally {
  withdrawClient(client);
}
