import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import console from "node:console";
import pg from "pg";
import {
  at,
  records,
  committed,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  newUser,
  authorize,
  sql,
  rpc,
  ok,
} from "../practitioner-schedules/fixture.mjs";
import { prepareDecision } from "./staff-decision-fixture.mjs";

export async function reassignment({
  f,
  source,
  call,
  send,
  decide,
  success,
  refused,
  assign,
  caps,
  rights,
  peer,
  role,
  system,
  foreign,
}) {
  const { target, service, location, token } = f;
  const dest = await f.add(),
    twin = await f.add();
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(
    `update reserve_internal.staff_members set public_display_name='Same label' where id in ('${dest}','${twin}')`,
  );
  const book = async (person, start) =>
    committed(await f.create(f.proposal(start, person))).appointment_id;
  const booking = await book(source, at(18));
  const roster = (booking, expected, who = token) =>
    call(who, "move_practitioners", { target, booking, expected });
  const day = (booking, expected, destination, dayNumber = 18, who = token) =>
    call(who, "named_move_day", {
      target,
      booking,
      expected,
      destination,
      on_date: "2026-11-" + dayNumber,
    });
  const choose = (preview, id, start) => {
    assert.ok(
      preview.starts.includes(start),
      "Fixture must review an offered start",
    );
    return decide(preview, id, start);
  };
  const list = success(await roster(booking, 1));
  assert.equal(list.current, source);
  assert.deepEqual(
    list.practitioners
      .filter((p) => p.label === "Same label")
      .map((p) => p.id)
      .sort(),
    [dest, twin].sort(),
  );
  assert.ok(
    list.practitioners.every(
      (p) => Object.keys(p).sort().join() === "id,label",
    ),
  );
  const p = success(await day(booking, 1, dest)),
    same = choose(p, booking, at(18));
  assert.ok(p.starts.includes(at(18)));
  const twinDay = success(await day(booking, 1, twin));
  assert.deepEqual(twinDay.proposed, p.proposed);
  assert.notEqual(twinDay.review, p.review);
  const initial = records(target);
  refused(await send({ ...same, practitioner: twin }), "preview_changed");
  for (const n of [2, 3]) {
    assign(system(n));
    assert.equal((await roster(booking, 1, peer)).status, 200);
    assert.equal((await day(booking, 1, dest, 18, peer)).status, 200);
  }
  assign(system(4));
  assert.equal((await roster(booking, 1, peer)).status, 403);
  assign(role);
  for (const missing of [...rights, "staff.read"]) {
    caps(...[...rights, "staff.read"].filter((c) => c !== missing));
    assert.equal((await roster(booking, 1, peer)).status, 403);
    assert.equal((await day(booking, 1, dest, 18, peer)).status, 403);
    assert.equal((await send(same, false, peer)).status, 403);
  }
  caps(...rights, "staff.read", "appointments.cancel_all");
  const foreignStaff = randomUUID();
  txn(
    `insert into reserve_internal.staff_members(id,tenant_id,name,status,revision) values ('${foreignStaff}','${foreign.target}','Other business practitioner','ACTIVE',1)`,
  );
  assert.ok((await day(booking, 1, foreignStaff)).status >= 400);
  assert.ok(
    (await send({ ...same, practitioner: foreignStaff })).status >= 400,
  );
  assert.deepEqual(records(target), initial);
  const unknown = await day(booking, 1, randomUUID());
  assert.ok(unknown.status >= 400);
  assert.ok(
    (
      await call(token, "move_practitioners", {
        target: foreign.target,
        booking,
        expected: 1,
      })
    ).status >= 400,
  );
  for (const [table, change, restore, predicate] of [
    [
      "staff_members",
      "status='ARCHIVED'",
      "status='ACTIVE'",
      "id='" + dest + "'",
    ],
    [
      "staff_members",
      "status='INACTIVE'",
      "status='ACTIVE'",
      "id='" + dest + "'",
    ],
    [
      "eligibility_links",
      "enabled=false",
      "enabled=true",
      "kind='STAFF_LOCATION' and staff_id='" +
        dest +
        "' and location_id='" +
        location +
        "'",
    ],
    [
      "eligibility_links",
      "enabled=false",
      "enabled=true",
      "kind='STAFF_SERVICE' and staff_id='" +
        dest +
        "' and service_id='" +
        service +
        "'",
    ],
  ]) {
    const set = (value) =>
      txn(
        "update reserve_internal." +
          table +
          " set " +
          value +
          " where " +
          predicate,
      );
    set(change);
    try {
      assert.ok(
        !success(await roster(booking, 1)).practitioners.some(
          (x) => x.id === dest,
        ),
      );
      assert.ok((await day(booking, 1, dest)).status >= 400);
      assert.ok((await send(same)).status >= 400);
    } finally {
      set(restore);
    }
  }
  txn(
    "update reserve_internal.operator_booking_policies set external_busy_required=true where staff_id='" +
      dest +
      "'",
  );
  try {
    refused(await day(booking, 1, dest), "required_source_unavailable");
    refused(await send(same), "required_source_unavailable");
  } finally {
    txn(
      "update reserve_internal.operator_booking_policies set external_busy_required=false where staff_id='" +
        dest +
        "'",
    );
  }
  const override = (person, field, val) =>
    txn(
      `update reserve_internal.eligibility_links set ${field}=${val} where kind='STAFF_SERVICE' and staff_id='${person}' and service_id='${service}'`,
    );
  for (const [field, v] of [
    ["price_override_minor_units", 500],
    ["duration_override_minutes", 40],
    ["buffer_before_override_minutes", 5],
    ["buffer_after_override_minutes", 5],
  ]) {
    override(dest, field, v);
    try {
      refused(await day(booking, 1, dest), "terms_changed");
      refused(await send(same), "terms_changed");
    } finally {
      override(dest, field, "null");
    }
  }
  override(source, "duration_override_minutes", 60);
  override(dest, "duration_override_minutes", 30);
  assert.equal(success(await day(booking, 1, dest)).review, p.review);
  // Establish both links after the lifecycle-withdrawal scenarios above.
  const readers = [];
  for (const staff of [source, dest]) {
    const u = await newUser(),
      credential = await authorize(f.client, u.token),
      member = randomUUID();
    txn(`insert into reserve.users(id) values('${u.id}') on conflict do nothing;
      insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${u.id}','ACTIVE');
      insert into reserve.membership_roles values('${member}','${system(4)}')`);
    const decision = await prepareDecision(token, {
      target,
      staff,
      member_user: u.id,
    });
    await ok(await rpc(token, "establish_staff_link", decision));
    readers.push(async () => {
      const response = await rpc(credential, "appointment_detail", {
        target,
        booking,
      });
      assert.equal(response.status, 200);
      return response.json();
    });
  }
  const occupied = async (person) =>
    (await f.occupancy(person, at(18), at(18) + 1)).count;
  assert.equal((await readers[0]()).revision, 1);
  assert.equal((await readers[1]()).error, "appointment_unavailable");
  for (const table of [
    "appointment_history",
    "appointment_mutation_receipts",
    "appointment_outbox",
  ]) {
    sql(`create function reserve_internal.fail_reassign() returns trigger language plpgsql as $$begin raise exception 'fixture';end$$;
      create trigger fail_reassign before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.fail_reassign()`);
    try {
      assert.ok((await send(same)).status >= 400);
      assert.deepEqual(records(target), initial);
    } finally {
      sql(
        "drop trigger fail_reassign on reserve_internal." +
          table +
          ";drop function reserve_internal.fail_reassign()",
      );
    }
  }
  const db = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  await db.connect();
  try {
    await db.query("begin isolation level serializable");
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(token.split(".")[1], "base64url").toString(),
    ]);
    await db.query(
      "select public.reserve_move_scheduled_appointment($1,$2,$3,$4,$5,$6,$7,$8,$9,false)",
      [
        target,
        booking,
        1,
        same.request_key,
        service,
        location,
        dest,
        same.start_ms,
        same.review,
      ],
    );
    assert.deepEqual([await occupied(source), await occupied(dest)], [1, 0]);
    assert.deepEqual(records(target), initial);
    await db.query("commit");
  } finally {
    await db.end();
  }
  assert.deepEqual([await occupied(source), await occupied(dest)], [0, 1]);
  assert.equal((await readers[0]()).error, "appointment_unavailable");
  assert.equal((await readers[1]()).revision, 2);
  const saved = success(await send(same, true));
  assert.deepEqual(success(await send(same)), saved);
  for (const changed of [
    { practitioner: twin },
    { start_ms: at(18, 10) },
    { expected: 2 },
    { review: twinDay.review },
  ])
    refused(await send({ ...same, ...changed }, true), "idempotency_conflict");
  override(source, "duration_override_minutes", "null");
  const fresh = records(target),
    old = initial.appointments.find((x) => x.id === booking),
    moved = fresh.appointments.find((x) => x.id === booking);
  for (const k of [
    "id",
    "booking_ref",
    "status",
    "confirmation",
    "service_id",
    "location_id",
    "start_ms",
    "price_minor_units",
    "currency",
    "duration_minutes",
    "buffer_before_minutes",
    "buffer_after_minutes",
    "booking_source",
    "origin_principal_id",
  ])
    assert.equal(moved[k], old[k]);
  const history = fresh.appointment_history.filter(
    (x) => x.appointment_id === booking && x.revision === 2,
  );
  assert.equal(history.length, 1);
  assert.deepEqual(history[0].previous_snapshot, old);
  assert.equal(history[0].actor_user_id, f.owner.id);
  assert.equal(history[0].occurred_at, moved.updated_at);
  assert.equal(
    fresh.appointment_outbox.filter(
      (x) =>
        x.appointment_id === booking &&
        x.event_type === "appointment.rescheduled" &&
        x.processing_state === "PENDING",
    ).length,
    1,
  );
  assert.deepEqual(fresh.booking_participants, initial.booking_participants);
  const rival = await book(twin, at(19)),
    rival2 = await book(source, at(19));
  const choices = await Promise.all(
    [rival, rival2].map(async (id) =>
      choose(success(await day(id, 1, dest, 19)), id, at(19, 14)),
    ),
  );
  const race = await Promise.all(
    choices.map((q, i) => send(q, false, i ? peer : token)),
  );
  assert.deepEqual(race.map((x) => x.status).sort(), [200, 409]);
  for (const [i, op] of [
    "cancel_scheduled_appointment",
    "confirm_pending_appointment",
    "check_in_appointment",
    "move",
  ].entries()) {
    const n = 20 + i,
      id = await book(source, at(n));
    let rev = 1;
    if (i === 1) committed(await f.change(f.confirm(id, rev++, "PENDING")));
    const q = choose(success(await day(id, rev, dest, n)), id, at(n, 14));
    const other =
      op === "move"
        ? choose(success(await day(id, rev, twin, n)), id, at(n, 15))
        : null;
    const results = await Promise.all([
      send(q),
      other
        ? send(other, false, peer)
        : call(peer, op, {
            target,
            booking: id,
            expected: rev,
            request_key: randomUUID(),
            receipt_only: false,
            ...(i === 0 ? { reason: "OTHER" } : {}),
          }),
    ]);
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
  }
  console.log(
    "PASS destination eligibility, roles, equal and changed overrides, identity binding, own-scope handoff, rollback, independent readers and contention",
  );
  const delegated = await book(source, at(25));
  const reviewed = choose(
    success(await day(delegated, 1, dest, 25, peer)),
    delegated,
    at(25),
  );
  const receipt = success(await send(reviewed, false, peer));
  caps(...rights.slice(0, 3));
  assert.deepEqual(success(await send(reviewed, true, peer)), receipt);
  caps(...rights.slice(1));
  assert.equal((await send(reviewed, true, peer)).status, 403);
  caps(...rights, "staff.read", "appointments.cancel_all");
  const id = await book(source, at(24));
  await book(source, at(24, 11));
  await book(dest, at(24, 11));
  const samples = {};
  const measure = async (k, work) => {
    const t = performance.now(),
      r = await work();
    (samples[k] ??= []).push(performance.now() - t);
    return r;
  };
  for (let i = 0; i < 32; i++) {
    const from = i % 2 ? dest : source,
      to = i % 2 ? source : dest,
      rev = i + 1;
    success(await measure("selection", () => roster(id, rev)));
    const d = success(await measure("proposal", () => day(id, rev, to, 24))),
      q = choose(d, id, at(24));
    refused(
      await measure("capacity", () => send({ ...q, start_ms: at(24, 11) })),
      "capacity_conflict",
    );
    success(await measure("commit", () => send(q)));
    refused(
      await measure("revision", () =>
        send({ ...q, request_key: randomUUID() }),
      ),
      "revision_conflict",
    );
    success(await measure("recovery", () => send(q, true)));
    assert.ok(
      success(
        await measure("original practitioner", () =>
          day(id, rev + 1, from, 24),
        ),
      ).starts.includes(at(24)),
    );
  }
  for (const [kind, values] of Object.entries(samples)) {
    const ms = values.slice(2).sort((a, b) => a - b);
    console.log(
      "Reassignment benchmark",
      JSON.stringify({
        kind,
        warmups: 2,
        samples: 30,
        p50: ms[14],
        p95: ms[28],
        worst: ms[29],
      }),
    );
  }
}
