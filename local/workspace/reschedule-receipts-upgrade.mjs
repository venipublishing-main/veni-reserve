import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import pg from "pg";
import {
  at,
  committed,
  records,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  approveClient,
  authorize,
  createBusiness,
  newUser,
  ok,
  revokeSession,
  rpc,
  sql,
  withdrawClient,
} from "../practitioner-schedules/fixture.mjs";

const legacy = "reschedule_operator_appointment",
  reviewed = "move_scheduled_appointment";
const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");

export async function historicalMoves(f, first) {
  const booking = committed(
    await f.create(f.proposal(at(5), first)),
  ).appointment_id;
  const differentService = f.services[1].id,
    differentLocation = f.locations[1].id;
  txn(`insert into reserve_internal.operator_booking_locations values('${f.target}','${differentLocation}',false,false);
    insert into reserve_internal.operator_booking_services values('${f.target}','${differentLocation}','${differentService}',false)`);
  await f.services[1].save({
    price_minor_units: 17500,
    currency_override: "ZAR",
  });
  const saved = [];
  for (const [index, fields] of [
    { selection: "NAMED", practitioner: first },
    { selection: "NO_PREFERENCE", practitioner: null },
    {
      selection: "NAMED",
      practitioner: first,
      service: differentService,
      location: differentLocation,
    },
  ].entries()) {
    const args = {
      target: f.target,
      booking,
      expected: index + 1,
      request_key: randomUUID(),
      service: null,
      location: null,
      start_ms: at(6 + index),
      ...fields,
    };
    const receipt = await ok(await rpc(f.token, legacy, args));
    assert.equal(receipt.revision, index + 2);
    saved.push({ args, receipt });
  }
  const visit = records(f.target).appointments.find((a) => a.id === booking);
  assert.deepEqual(
    [
      visit.service_id,
      visit.location_id,
      visit.duration_minutes,
      visit.price_minor_units,
    ],
    [differentService, differentLocation, 45, 17500],
  );
  return saved;
}

async function denied(response, status, message) {
  assert.equal(response.status, status);
  assert.equal((await response.json()).message, message);
}

export async function verifyUpgrade(f, history, workspace) {
  const { target, token } = f;
  const db = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  await db.connect();
  // Each direct call runs as the same authenticated user as the corresponding PostgREST request.
  const direct = async (fn, values, who = token) => {
    await db.query("begin isolation level serializable");
    try {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        Buffer.from(who.split(".")[1], "base64url").toString(),
      ]);
      const slots = values.map((_, i) => "$" + (i + 1)).join(",");
      const answer = await db.query(
        "select " + fn + "(" + slots + ") as receipt",
        values,
      );
      await db.query("commit");
      return answer.rows[0].receipt;
    } catch (e) {
      await db.query("rollback");
      throw e;
    }
  };
  const oldValues = (a) => [
    a.target,
    a.booking,
    a.expected,
    a.request_key,
    a.service,
    a.location,
    a.start_ms,
    a.selection,
    a.practitioner,
  ];
  const currentValues = (a) => [
    a.target,
    a.booking,
    a.expected,
    a.request_key,
    a.service,
    a.location,
    a.practitioner,
    a.start_ms,
    a.review,
    a.receipt_only,
  ];
  const base = history[0].args;
  const privateLegacy = "reserve_internal." + legacy,
    privateMove = "reserve_internal." + reviewed;
  const current = workspace[1].args;
  try {
    const actor = await newUser(),
      peer = await authorize(f.client, actor.token),
      foreign = await createBusiness(peer);
    const membership = randomUUID();
    txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${membership}','${target}','${actor.id}','ACTIVE');
      insert into reserve.membership_roles values('${membership}','10000000-0000-4000-8000-000000000002')`);
    const otherVisit = JSON.parse(
      sql(
        `select to_jsonb(a) from reserve_internal.appointments a where tenant_id<>'${target}' limit 1`,
      ),
    );
    const foreignStaff = randomUUID();
    txn(
      `insert into reserve_internal.staff_members(id,tenant_id,name,status,revision) values ('${foreignStaff}','${foreign.target}','Foreign synthetic practitioner','ACTIVE',1)`,
    );
    const before = records(target);
    for (const { args, receipt } of history) {
      assert.deepEqual(await ok(await rpc(token, legacy, args)), receipt);
      assert.deepEqual(await direct(privateLegacy, oldValues(args)), receipt);
      await denied(
        await rpc(peer, legacy, args),
        409,
        "reviewed_rescheduling_required",
      );
    }
    for (const { args, receipt } of workspace) {
      for (const receipt_only of [true, false])
        assert.deepEqual(
          await ok(await rpc(token, reviewed, { ...args, receipt_only })),
          receipt,
        );
      assert.deepEqual(
        await direct(
          privateMove,
          currentValues({ ...args, receipt_only: true }),
        ),
        receipt,
      );
    }
    for (const fields of [
      { booking: randomUUID() },
      { expected: 99 },
      { service: f.service },
      { location: f.location },
      { start_ms: at(10) },
      { selection: "NO_PREFERENCE", practitioner: null },
      { practitioner: foreignStaff },
    ]) {
      const changed = { ...base, ...fields };
      await denied(
        await rpc(token, legacy, changed),
        409,
        "idempotency_conflict",
      );
      await assert.rejects(direct(privateLegacy, oldValues(changed)), {
        code: "PT409",
        message: "idempotency_conflict",
      });
    }
    for (const fields of [
      {},
      { booking: otherVisit.id },
      { service: otherVisit.service_id },
      { location: otherVisit.location_id },
      { selection: "NO_PREFERENCE", practitioner: null },
      { practitioner: foreignStaff },
      { service: randomUUID() },
      { location: randomUUID() },
      history[2].args,
    ]) {
      const fresh = { ...base, ...fields, request_key: randomUUID() };
      await denied(
        await rpc(token, legacy, fresh),
        409,
        "reviewed_rescheduling_required",
      );
      await assert.rejects(direct(privateLegacy, oldValues(fresh)), {
        code: "PT409",
        message: "reviewed_rescheduling_required",
      });
    }
    const candidate = async (who, destination) =>
      ok(
        await rpc(who, "named_move_day", {
          target,
          booking: current.booking,
          expected: 3,
          on_date: "2026-11-01",
          destination,
        }),
      );
    const named = await candidate(token, base.practitioner);
    const freshMove = {
      ...current,
      expected: 3,
      request_key: randomUUID(),
      practitioner: named.practitioner,
      start_ms: current.start_ms,
      review: named.review,
      receipt_only: false,
    };
    for (const fields of [
      { service: otherVisit.service_id },
      { location: otherVisit.location_id },
    ]) {
      await assert.rejects(
        direct(privateMove, currentValues({ ...freshMove, ...fields })),
        { code: "PT409", message: "assignment_changed" },
      );
    }
    const broader = history[2].args;
    await f.services[1].save({ price_minor_units: 20000 });
    await denied(
      await rpc(token, legacy, {
        ...broader,
        expected: 4,
        start_ms: at(9),
        request_key: randomUUID(),
      }),
      409,
      "reviewed_rescheduling_required",
    );
    await denied(
      await rpc(token, "appointment_move_day", {
        target,
        booking: broader.booking,
        expected: 4,
        on_date: "2026-11-09",
      }),
      409,
      "terms_changed",
    );
    await assert.rejects(
      direct("reserve_internal.change_appointment", [
        target,
        base.booking,
        1,
        randomUUID(),
        "rescheduled",
        null,
        null,
        at(7),
        "NAMED",
        base.practitioner,
        null,
      ]),
      { code: "42501" },
    );
    await assert.rejects(
      direct("reserve_internal.resolve_booking_assignment", [
        target,
        f.service,
        f.location,
        at(7),
        "NAMED",
        base.practitioner,
        base.booking,
      ]),
      { code: "42501" },
    );
    // Change only the owner's role assignment in this synthetic tenant.
    const member = sql(
      `select id from reserve.memberships where user_id='${f.owner.id}' and tenant_id='${target}'`,
    );
    const custom = randomUUID(),
      owner = "10000000-0000-4000-8000-000000000001";
    txn(`insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','recovery','Recovery desk');
      insert into reserve.membership_roles values('${membership}','${owner}');
      delete from reserve.membership_roles where membership_id='${member}' and role_id='${owner}';
      insert into reserve.membership_roles values('${member}','${custom}')`);
    const rights = [
      "tenant.read",
      "appointments.read_all",
      "appointments.update_all",
    ];
    const caps = (codes) =>
      txn(
        `delete from reserve.role_permissions where role_id='${custom}';insert into reserve.role_permissions values ` +
          codes.map((c) => `('${custom}','${c}')`).join(","),
      );
    try {
      caps(rights);
      await assert.rejects(direct(privateMove, currentValues(freshMove)), {
        code: "PT403",
      });
      caps([...rights, "availability.read_all"]);
      await assert.rejects(direct(privateMove, currentValues(freshMove)), {
        code: "PT403",
      });
      caps(rights);
      for (const { args, receipt } of history)
        assert.deepEqual(await ok(await rpc(token, legacy, args)), receipt);
      for (const { args, receipt } of workspace)
        assert.deepEqual(
          await ok(await rpc(token, reviewed, { ...args, receipt_only: true })),
          receipt,
        );
      for (const missing of rights) {
        caps(rights.filter((c) => c !== missing));
        await denied(await rpc(token, legacy, base), 403, "unauthorized");
        await assert.rejects(direct(privateLegacy, oldValues(base)), {
          code: "PT403",
        });
        await denied(
          await rpc(token, reviewed, { ...current, receipt_only: true }),
          403,
          "unauthorized",
        );
      }
    } finally {
      txn(
        `insert into reserve.membership_roles values('${member}','${owner}');
         delete from reserve.membership_roles where membership_id='${member}' and role_id='${custom}';
         delete from reserve.membership_roles where membership_id='${membership}' and role_id='${owner}'`,
      );
    }
    const expired = await authorize(f.client, f.owner.token);
    await revokeSession(expired);
    await denied(await rpc(expired, legacy, base), 403, "unauthorized");
    withdrawClient(f.client);
    try {
      await denied(await rpc(token, legacy, base), 403, "unauthorized");
      await assert.rejects(
        direct(privateMove, currentValues({ ...current, receipt_only: true })),
        { code: "PT403" },
      );
    } finally {
      approveClient(f.client);
    }
    assert.deepEqual(records(target), before);
    const transferred = await direct(privateMove, currentValues(freshMove));
    assert.equal(transferred.revision, 4);
    assert.deepEqual(
      await ok(
        await rpc(token, reviewed, { ...freshMove, receipt_only: true }),
      ),
      transferred,
    );
    for (const { args, receipt } of workspace)
      assert.deepEqual(
        await ok(await rpc(token, reviewed, { ...args, receipt_only: true })),
        receipt,
      );
    console.log(
      "PASS v45 five genuine receipt families, matching public/private replay, current authority, denied unmatched and altered commands, immutable booking evidence and capacity",
    );
  } finally {
    await db.end();
  }
}
