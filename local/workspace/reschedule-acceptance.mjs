import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import console from "node:console";
import process from "node:process";
import pg from "pg";
import {
  at,
  withEngine,
  fixedCommitClock,
  committed,
  records,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  sql,
  rpc,
  newUser,
  authorize,
  createBusiness,
  revokeSession,
  withdrawClient,
  approveClient,
  withFixtureClock,
} from "../practitioner-schedules/fixture.mjs";
import { projectMoveDay } from "../../app/lib/appointment-move.ts";

const minute = 60000;
const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
async function call(token, name, input) {
  for (let i = 0; i < 4; i++) {
    const response = await rpc(token, name, input),
      body = await response.json();
    if (["40001", "40P01"].includes(body.code)) continue;
    return { status: response.status, body };
  }
  throw Error("Repeated serialization failures");
}
function success(r) {
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}
function refused(r, code) {
  assert.ok(r.status >= 400, JSON.stringify(r.body));
  assert.equal(r.body.message, code);
}
await withEngine(async (f) =>
  fixedCommitClock(async () => {
    const { target, token, service, location } = f,
      practitioner = await f.add(),
      user = await newUser(),
      peer = await authorize(f.client, user.token);
    const foreign = await createBusiness(peer),
      member = randomUUID(),
      role = randomUUID();
    txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${target}','CUSTOM','move','Scheduling desk')`);
    const system = (n) => "10000000-0000-4000-8000-00000000000" + n;
    const assign = (id) =>
      txn(
        `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${id}')`,
      );
    const caps = (...codes) =>
      txn(
        `delete from reserve.role_permissions where role_id='${role}';insert into reserve.role_permissions values ${codes.map((c) => `('${role}','${c}')`).join(",")}`,
      );
    const rights = [
      "tenant.read",
      "appointments.read_all",
      "appointments.update_all",
      "availability.read_all",
    ];
    const book = async (start) =>
      committed(await f.create(f.proposal(start, practitioner))).appointment_id;
    const preview = (booking, expected, on_date = "2026-11-01", who = token) =>
      call(who, "appointment_move_day", { target, booking, expected, on_date });
    const decide = (p, booking, start_ms) => ({
      target,
      booking,
      expected: p.revision,
      request_key: randomUUID(),
      service: p.service,
      location: p.location,
      practitioner: p.practitioner,
      review: p.review,
      start_ms,
    });
    const send = (input, receipt_only = false, who = token) =>
      call(who, "move_scheduled_appointment", { ...input, receipt_only });
    const id = await book(at(1)),
      busy = await book(at(1, 11)),
      first = success(await preview(id, 1));
    projectMoveDay(first, 1, "2026-11-01");
    assert.ok(
      !JSON.stringify(first).match(
        /customer|participant|currency|price|occupied|booking_ref/,
      ),
    );
    const overlapping = at(1) + 15 * minute;
    assert.ok(first.starts.includes(overlapping));
    assert.ok(!first.starts.includes(at(1, 11) - 15 * minute));
    const input = decide(first, id, overlapping);
    const historical = {
      target,
      booking: id,
      expected: 1,
      request_key: randomUUID(),
      service,
      location,
      practitioner,
      selection: "NAMED",
      start_ms: at(1, 10),
    };
    const guard = (who, fn, args) =>
      sql(`begin isolation level serializable;set local role authenticated;set local request.jwt.claims='${Buffer.from(who.split(".")[1], "base64url").toString().replaceAll("'", "''")}';
    do $$begin perform reserve_internal.${fn}(${args});raise exception 'Expected denial';exception when sqlstate 'PT403' then null;end$$;rollback`);
    assign(role);
    caps(...rights.slice(1));
    guard(
      peer,
      "reschedule_operator_appointment",
      `'${target}','${id}',1,'${input.request_key}','${service}','${location}',${overlapping},'NAMED','${practitioner}'`,
    );
    guard(peer, "appointment_move_day", `'${target}','${id}',1,'2026-11-01'`);
    guard(
      peer,
      "move_scheduled_appointment",
      `'${target}','${id}',1,'${input.request_key}','${service}','${location}','${practitioner}',${overlapping},'${input.review}',true`,
    );
    for (const codes of [
      rights.slice(1),
      ["tenant.read", "appointments.read_own"],
      ["tenant.read", "appointments.read_all", "appointments.cancel_all"],
      ["tenant.read", "appointments.update_all"],
      ["tenant.read", "appointments.read_all", "appointments.update_all"],
    ]) {
      caps(...codes);
      assert.equal((await preview(id, 1, first.date, peer)).status, 403);
      assert.equal((await send(input, false, peer)).status, 403);
    }
    assign(system(4));
    assert.equal((await send(input, false, peer)).status, 403);
    for (const n of [2, 3]) {
      assign(system(n));
      assert.ok(
        success(await preview(id, 1, first.date, peer)).starts.includes(
          overlapping,
        ),
      );
    }
    assign(role);
    caps(...rights);
    for (const who of [token, peer])
      for (const booking of [randomUUID(), id]) {
        const otherTarget = booking === id ? foreign.target : target;
        const r = await call(who, "appointment_move_day", {
          target: otherTarget,
          booking,
          expected: 1,
          on_date: first.date,
        });
        assert.ok([403, 409].includes(r.status));
        assert.ok(!r.body.starts);
      }
    const snapshot = () => records(target);
    const initial = snapshot();
    for (const [patch, why] of [
      [{ start_ms: at(1) }, "no_change"],
      [{ start_ms: overlapping + 1 }, "invalid_input"],
      [{ start_ms: at(1, 11) }, "capacity_conflict"],
      [{ location: randomUUID() }, "assignment_changed"],
      [{ review: "0".repeat(64) }, "preview_changed"],
    ]) {
      refused(await send({ ...input, ...patch }), why);
      assert.deepEqual(snapshot(), initial);
    }
    for (const [field, v, restore] of [
      ["price_minor_units", "100", "null"],
      ["duration_minutes", "31", "30"],
      ["buffer_before_minutes", "1", "0"],
      ["buffer_after_minutes", "1", "0"],
    ]) {
      txn(
        `update reserve_internal.services set ${field}=${v} where id='${service}'`,
      );
      try {
        refused(await preview(id, 1), "terms_changed");
        refused(await send(input), "terms_changed");
        assert.deepEqual(snapshot(), initial);
      } finally {
        txn(
          `update reserve_internal.services set ${field}=${restore} where id='${service}'`,
        );
      }
    }
    for (const [table, field, where] of [
      [
        "operator_booking_locations",
        "hours_required",
        `location_id='${location}'`,
      ],
      [
        "operator_booking_locations",
        "capacity_required",
        `location_id='${location}'`,
      ],
      [
        "operator_booking_services",
        "resources_required",
        `service_id='${service}'`,
      ],
      [
        "operator_booking_policies",
        "external_busy_required",
        `staff_id='${practitioner}'`,
      ],
    ]) {
      const set = (v) =>
        txn(
          `update reserve_internal.${table} set ${field}=${v} where tenant_id='${target}' and ${where}`,
        );
      set(true);
      try {
        refused(await preview(id, 1), "required_source_unavailable");
        refused(await send(input), "required_source_unavailable");
      } finally {
        set(false);
      }
    }
    await withFixtureClock("2026-03-01T00:07Z", async () => {
      refused(await send(input), "preview_changed");
    });
    for (const table of [
      "appointment_history",
      "appointment_mutation_receipts",
      "appointment_outbox",
    ]) {
      sql(`create function reserve_internal.move_abort() returns trigger language plpgsql as $$ begin raise exception 'fixture';end $$;
      create trigger move_abort before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.move_abort()`);
      try {
        assert.equal((await send(input)).status, 503);
        assert.deepEqual(snapshot(), initial);
      } finally {
        sql(
          `drop trigger move_abort on reserve_internal.${table};drop function reserve_internal.move_abort()`,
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
          id,
          1,
          input.request_key,
          service,
          location,
          practitioner,
          overlapping,
          input.review,
        ],
      );
      assert.deepEqual(snapshot(), initial);
      assert.equal(
        (await f.occupancy(practitioner, at(1), at(1) + 1)).count,
        1,
      );
      assert.deepEqual(success(await send(input, true)), { recorded: false });
      await db.query("rollback");
    } finally {
      await db.end();
    }
    const [one, two] = await Promise.all([send(input), send(input)]);
    assert.deepEqual(success(one), success(two));
    assert.equal(one.body.revision, 2);
    const after = snapshot(),
      old = initial.appointments.find((a) => a.id === id),
      now = after.appointments.find((a) => a.id === id);
    for (const k of [
      "booking_ref",
      "booking_source",
      "origin_principal_id",
      "confirmation",
      "price_minor_units",
      "currency",
      "duration_minutes",
      "buffer_before_minutes",
      "buffer_after_minutes",
      "staff_id",
      "location_id",
      "service_id",
      "status",
    ])
      assert.equal(now[k], old[k]);
    assert.deepEqual(initial.booking_participants, after.booking_participants);
    const event = after.appointment_outbox.find(
      (o) => o.appointment_id === id && o.revision === 2,
    );
    const history = after.appointment_history.find(
      (h) => h.appointment_id === id && h.revision === 2,
    );
    assert.deepEqual(
      [
        event.event_type,
        event.processing_state,
        history.actor_user_id,
        history.occurred_at,
      ],
      ["appointment.rescheduled", "PENDING", f.owner.id, now.updated_at],
    );
    assert.deepEqual(history.previous_snapshot, old);
    for (const change of [
      { expected: 2 },
      { booking: busy },
      { start_ms: at(1, 10) },
      { practitioner: randomUUID() },
      { service: randomUUID() },
      { review: "a".repeat(64) },
    ])
      for (const mode of [true, false])
        refused(
          await send({ ...input, ...change }, mode),
          "idempotency_conflict",
        );
    assert.equal((await f.occupancy(practitioner, at(1), at(1) + 1)).count, 0);
    const legacy = await call(peer, "reschedule_operator_appointment", {
      ...historical,
      expected: 2,
    });
    refused(legacy, "reviewed_rescheduling_required");
    caps(...rights.slice(1));
    assert.equal(
      (
        await call(peer, "reschedule_operator_appointment", {
          ...historical,
          expected: 2,
        })
      ).status,
      403,
    );
    caps(...rights);
    assert.deepEqual(success(await send(input, true)), one.body);
    const rival = await book(at(2)),
      rival2 = await book(at(2, 11));
    const p1 = success(await preview(rival, 1, "2026-11-02")),
      p2 = success(await preview(rival2, 1, "2026-11-02"));
    const pair = await Promise.all([
      send(decide(p1, rival, at(2, 10))),
      send(decide(p2, rival2, at(2, 10)), false, peer),
    ]);
    assert.deepEqual(pair.map((x) => x.status).sort(), [200, 409]);
    assert.equal(
      (await f.occupancy(practitioner, at(2, 10), at(2, 10) + 1)).count,
      1,
    );
    const conflictTarget = await book(at(3)),
      p3 = success(await preview(conflictTarget, 1, "2026-11-03"));
    const alternatives = await Promise.all([
      send(decide(p3, conflictTarget, at(3, 10))),
      send(decide(p3, conflictTarget, at(3, 11)), false, peer),
    ]);
    assert.deepEqual(alternatives.map((x) => x.status).sort(), [200, 409]);
    for (const [i, op] of [
      "cancel_scheduled_appointment",
      "check_in_appointment",
      "confirm_pending_appointment",
    ].entries()) {
      const day = 4 + i,
        item = await book(at(day));
      let rev = 1;
      if (i === 2) {
        committed(await f.change(f.confirm(item, rev++, "PENDING")));
      }
      const p = success(await preview(item, rev, "2026-11-0" + day));
      const choice = decide(p, item, at(day, 10));
      const results = await Promise.all([
        send(choice, false, peer),
        call(token, op, {
          target,
          booking: item,
          expected: rev,
          request_key: randomUUID(),
          receipt_only: false,
          ...(i === 0 ? { reason: "OTHER" } : {}),
        }),
      ]);
      assert.deepEqual(results.map((x) => x.status).sort(), [200, 409]);
    }
    for (const [i, n] of [2, 3].entries()) {
      assign(system(n));
      const d = 12 + i,
        item = await book(at(d)),
        p = success(await preview(item, 1, "2026-11-" + d, peer));
      success(await send(decide(p, item, at(d, 10)), false, peer));
    }
    assign(role);
    caps(...rights);
    const guarded = await book(at(14)),
      day14 = () => preview(guarded, 1, "2026-11-14");
    const proposal = decide(success(await day14()), guarded, at(14, 10));
    const unchanged = await f.read(guarded);
    const scopedDecision = decide(
      success(await preview(guarded, 1, "2026-11-14", peer)),
      guarded,
      at(14, 11),
    );
    caps(
      "tenant.read",
      "appointments.read_all",
      "appointments.cancel_all",
      "availability.read_all",
    );
    assert.equal((await send(scopedDecision, false, peer)).status, 403);
    caps(...rights);
    const retainedBooking = await book(at(17)),
      peerMove = decide(
        success(await preview(retainedBooking, 1, "2026-11-17", peer)),
        retainedBooking,
        at(17, 10),
      );
    const peerReceipt = success(await send(peerMove, false, peer));
    for (const missing of rights.slice(0, 3)) {
      caps(...rights.filter((code) => code !== missing));
      assert.equal((await send(peerMove, true, peer)).status, 403);
    }
    caps(...rights.slice(0, 3));
    assert.deepEqual(success(await send(peerMove, true, peer)), peerReceipt);
    caps(...rights);
    for (const [field, value] of [
      ["min_notice_minutes", 525600],
      ["max_advance_days", 1],
    ]) {
      txn(
        `update reserve_internal.services set ${field}=${value} where id='${service}'`,
      );
      try {
        assert.deepEqual(success(await day14()).starts, []);
        refused(await send(proposal), "booking_window");
      } finally {
        txn(
          `update reserve_internal.services set ${field}=null where id='${service}'`,
        );
      }
    }
    const exception = {
      entry: randomUUID(),
      practitioner,
      location: null,
      on_date: "2026-11-14",
      opens: null,
      closes: null,
    };
    await f.write("save_dated_exception", {
      ...exception,
      expected: 0,
      cancel: false,
    });
    try {
      assert.deepEqual(success(await day14()).starts, []);
      refused(await send(proposal), "unavailable_start");
    } finally {
      await f.write("save_dated_exception", {
        ...exception,
        expected: 1,
        cancel: true,
      });
    }
    const setLink = (enabled) =>
      txn(
        `update reserve_internal.eligibility_links set enabled=${enabled} where tenant_id='${target}' and kind='STAFF_SERVICE' and staff_id='${practitioner}' and service_id='${service}'`,
      );
    setLink(false);
    try {
      refused(await day14(), "ineligible");
      refused(await send(proposal), "ineligible");
    } finally {
      setLink(true);
    }
    txn(
      `update reserve_internal.services set name='Changed service label' where id='${service}'`,
    );
    try {
      refused(await send(proposal), "preview_changed");
      assert.equal(
        success(await day14()).proposed.service_name,
        "Changed service label",
      );
    } finally {
      txn(
        `update reserve_internal.services set name='Synthetic service 0' where id='${service}'`,
      );
    }
    assert.deepEqual(await f.read(guarded), unchanged);
    txn(
      `update reserve_internal.services set price_minor_units=12000,currency_override='USD' where id='${service}'`,
    );
    const priced = await book(at(15)),
      paidProposal = decide(
        success(await preview(priced, 1, "2026-11-15")),
        priced,
        at(15, 10),
      );
    txn(
      `update reserve_internal.services set currency_override='ZAR' where id='${service}'`,
    );
    try {
      refused(await preview(priced, 1, "2026-11-15"), "terms_changed");
      refused(await send(paidProposal), "terms_changed");
    } finally {
      txn(
        `update reserve_internal.services set price_minor_units=null,currency_override=null where id='${service}'`,
      );
    }
    await f.setZone("America/New_York");
    const ny = await f.add();
    const dst = committed(
      await f.create(f.proposal(at(16), ny)),
    ).appointment_id;
    await f.setZone("Africa/Johannesburg");
    txn(
      `update reserve_internal.locations set timezone_override='Asia/Tokyo' where id='${location}'`,
    );
    for (const [date, excluded, allowed] of [
      [
        "2026-11-01",
        ["2026-11-01T05:15Z", "2026-11-01T06:15Z"],
        "2026-11-01T08:15Z",
      ],
      ["2026-03-08", ["2026-03-08T06:45Z"], "2026-03-08T08:15Z"],
    ]) {
      const d = success(await preview(dst, 1, date));
      assert.equal(d.timezone, "America/New_York");
      assert.equal(d.business_timezone, "Africa/Johannesburg");
      assert.equal(d.proposed.location_timezone, "Asia/Tokyo");
      for (const t of excluded) assert.ok(!d.starts.includes(Date.parse(t)));
      assert.ok(d.starts.includes(Date.parse(allowed)));
    }
    txn(
      `update reserve_internal.locations set timezone_override=null where id='${location}'`,
    );
    console.log(
      "PASS roles, commercial currency, notice/horizon, closure, eligibility, stale operational terms and distinct zones through DST",
    );
    const newToken = await authorize(f.client, f.owner.token);
    await revokeSession(newToken);
    assert.equal((await send(input, true, newToken)).status, 403);
    withdrawClient(f.client);
    try {
      assert.equal((await send(input, true)).status, 403);
    } finally {
      approveClient(f.client);
    }
    console.log(
      "PASS real move authority, exact receipts, material terms, occupied ranges, three rollback boundaries, independent readers and mixed decisions",
    );
    if (process.argv.includes("--reassignment"))
      await (
        await import("./reassignment-acceptance.mjs")
      ).reassignment({
        f,
        source: practitioner,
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
      });
    const samples = {};
    const measure = async (label, fn) => {
      const t = performance.now();
      const value = await fn();
      (samples[label] ??= []).push(performance.now() - t);
      return value;
    };
    const item = await book(at(7)),
      blocked = at(7, 11);
    await book(blocked);
    let rev = 1;
    for (let i = 0; i < 32; i++) {
      const oldStart = i % 2 ? at(7, 10) : at(7),
        next = i % 2 ? at(7) : at(7, 10);
      const p = success(
        await measure("proposal", () => preview(item, rev, "2026-11-07")),
      );
      const move = decide(p, item, next);
      refused(
        await measure("capacity", () => send({ ...move, start_ms: blocked })),
        "capacity_conflict",
      );
      success(await measure("commit", () => send(move)));
      rev++;
      refused(
        await measure("revision", () =>
          send({ ...move, request_key: randomUUID() }),
        ),
        "revision_conflict",
      );
      success(await measure("recovery", () => send(move, true)));
      assert.ok(
        success(
          await measure("original slot", () =>
            preview(item, rev, "2026-11-07"),
          ),
        ).starts.includes(oldStart),
      );
    }
    for (const [kind, values] of Object.entries(samples)) {
      const ms = values.slice(2).sort((a, b) => a - b);
      console.log(
        "Reschedule benchmark",
        JSON.stringify({
          kind,
          warmups: 2,
          samples: ms.length,
          p50: ms[14],
          p95: ms[28],
          worst: ms[29],
        }),
      );
    }
  }),
);
