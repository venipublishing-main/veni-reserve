import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import console from "node:console";
import { performance } from "node:perf_hooks";
import pg from "pg";
import {
  withEngine,
  fixedCommitClock,
  at,
  records,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  createBusiness,
  catalogueRecord,
  rpc,
  sql,
  newUser,
  authorize,
  withdrawClient,
  approveClient,
  revokeSession,
} from "../practitioner-schedules/fixture.mjs";

const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
await withEngine(async (f) =>
  fixedCommitClock(async () => {
    const { target, customer, service, location, token } = f,
      practitioner = await f.add();
    const send = async (name, args, who = token) => {
      let retries = 0;
      for (;;) {
        const r = await rpc(who, name, { target, ...args }),
          v = await r.json();
        if (["40001", "40P01"].includes(v.code) && retries < 3) {
          retries++;
          continue;
        }
        return { status: r.status, v, retries };
      }
    };
    const success = (r) => (
      assert.equal(r.status, 200, JSON.stringify(r.v)),
      r.v
    );
    const refused = (r, msg) => (
      assert.ok(r.status >= 400, JSON.stringify(r)),
      assert.equal(r.v.message, msg)
    );
    const ids = { customer, service, location, practitioner };
    const assignment = (ms) => ({ ...ids, start_ms: ms });
    const offer = async (ms) =>
      success(await send("creation_review", assignment(ms)));
    const cmd = async (ms) => ({
      ...assignment(ms),
      request_key: randomUUID(),
      review: (await offer(ms)).review,
    });
    const commit = (d, receipt_only = false, who = token) =>
      send("commit_creation", { ...d, receipt_only }, who);
    const twin = randomUUID();
    txn(`insert into reserve_internal.customers values('${twin}','${target}');
 insert into reserve_internal.customer_profiles values('${target}','${customer}','Morgan','Vale','morgan@example.invalid','+27821110001'),
 ('${target}','${twin}','Morgan','Vale','other@example.invalid','+27821110002')`);
    const lookup = { search: "Morgan Vale", after_id: null };
    const rows = success(await send("creation_customers", lookup));
    assert.equal(rows.length, 2);
    assert.deepEqual(Object.keys(rows[0]).sort(), [
      "id",
      "label",
      "phone_suffix",
    ]);
    assert.notEqual(rows[0].phone_suffix, rows[1].phone_suffix);
    assert.deepEqual(
      success(
        await send("creation_customers", { ...lookup, after_id: rows[0].id }),
      ),
      rows.slice(1),
    );
    assert.deepEqual(
      success(await send("creation_customers", { ...lookup, search: "%_" })),
      [],
    );
    for (const query of [
      { service: null, location: null },
      { service, location: null },
      { service, location },
    ]) {
      const list = success(
        await send("creation_choices", { ...query, after_id: null }),
      );
      assert.ok(list.length);
      assert.deepEqual(Object.keys(list[0]).sort(), ["id", "label"]);
    }
    const base = { ...ids, on_date: "2026-11-02" };
    assert.ok(success(await send("creation_day", base)).starts.includes(at(2)));
    const d = await cmd(at(2)),
      newReceipt = success(await commit(d, true));
    assert.deepEqual(newReceipt, { recorded: false });
    const before = records(target);
    const staffRole = (n) => "10000000-0000-4000-8000-00000000000" + n;
    const user = await newUser(),
      peer = await authorize(f.client, user.token),
      member = randomUUID(),
      custom = randomUUID();
    txn(`insert into reserve.users(id) values('${user.id}') on conflict do nothing;
 insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE')`);
    txn(
      `insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','booking_desk','Booking desk')`,
    );
    const assign = (role) =>
      txn(
        `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${role}')`,
      );
    for (const role of [1, 2, 3, 4]) {
      assign(staffRole(role));
      const result = await send("creation_review", assignment(at(2)), peer);
      if (role === 4) refused(result, "unauthorized");
      else success(result);
    }
    assign(custom);
    const rights = [
      "tenant.read",
      "appointments.create",
      "customers.read_all",
      "services.read",
      "staff.read",
      "availability.read_all",
    ];
    const caps = (permissions) =>
      txn(
        `delete from reserve.role_permissions where role_id='${custom}';
 insert into reserve.role_permissions values ` +
          permissions.map((p) => `('${custom}','${p}')`).join(","),
      );
    for (const missing of rights) {
      caps(rights.filter((c) => c !== missing));
      refused(
        await send("creation_review", assignment(at(2)), peer),
        "unauthorized",
      );
      if (["tenant.read", "appointments.create"].includes(missing)) {
        refused(await commit(d, true, peer), "unauthorized");
        refused(
          await send(
            "create_operator_appointment",
            {
              ...assignment(at(2)),
              selection: "NAMED",
              request_key: randomUUID(),
            },
            peer,
          ),
          "unauthorized",
        );
      }
    }
    for (const right of [
      "appointments.update_all",
      "appointments.cancel_all",
    ]) {
      caps(["tenant.read", right]);
      refused(await commit(d, false, peer), "unauthorized");
    }
    caps(rights);
    refused(await commit(d, false, peer), "offer_changed");
    const privateDb = new pg.Client({
      host: "127.0.0.1",
      port: 59422,
      database: "postgres",
      user: "postgres",
      password: "postgres",
    });
    await privateDb.connect();
    try {
      const defs = sql(
        "select oid::regprocedure::text from pg_proc where pronamespace='reserve_internal'::regnamespace and proname in ('create_booking_decision','named_grid_starts','creation_subject','creation_stamp','resolve_booking_assignment','require_creation_selection')",
      ).split(/\r?\n/);
      assert.equal(defs.length, 6);
      for (const fn of defs)
        assert.equal(
          sql(
            `select has_function_privilege('authenticated','${fn}','execute') or has_function_privilege('anon','${fn}','execute') or has_function_privilege('service_role','${fn}','execute')`,
          ),
          "f",
        );
      await privateDb.query("begin isolation level serializable");
      await privateDb.query("set local role authenticated");
      await privateDb.query("select set_config('request.jwt.claims',$1,true)", [
        Buffer.from(token.split(".")[1], "base64url").toString(),
      ]);
      await assert.rejects(
        privateDb.query(
          "select reserve_internal.create_operator_appointment($1,$2,$3,$4,'NAMED',$5,$6,$7)",
          [
            target,
            service,
            location,
            d.start_ms,
            practitioner,
            customer,
            d.request_key,
          ],
        ),
        { message: "reviewed_creation_required" },
      );
      await privateDb.query("rollback");
      // A second connection observes the whole original state until the creating transaction commits.
      await privateDb.query("begin isolation level serializable");
      await privateDb.query("set local role authenticated");
      await privateDb.query("select set_config('request.jwt.claims',$1,true)", [
        Buffer.from(token.split(".")[1], "base64url").toString(),
      ]);
      const q = await privateDb.query(
        "select reserve_internal.commit_creation($1,$2,$3,$4,$5,$6,$7,$8,false) as receipt",
        [
          target,
          service,
          location,
          d.start_ms,
          practitioner,
          customer,
          d.request_key,
          d.review,
        ],
      );
      assert.ok(q.rows[0].receipt.appointment_id);
      assert.deepEqual(records(target), before);
      await privateDb.query("rollback");
    } finally {
      await privateDb.end();
    }
    const foreign = await createBusiness(token);
    const fc = randomUUID();
    txn(
      `insert into reserve_internal.customers values('${fc}','${foreign.target}');insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${foreign.target}','${fc}','Other','Customer')`,
    );
    const makeRecord = async (kind, attributes) => {
      const row = catalogueRecord(token, foreign.target, kind, kind, {
        ...attributes,
        status: "ACTIVE",
        public_visible: true,
        sort_order: 0,
      });
      await row.save();
      return row.id;
    };
    const foreignService = await makeRecord("service", {
      name: "Other service",
      description: null,
      category: null,
      duration_minutes: 30,
      price_minor_units: null,
      currency_override: null,
      price_display: "HIDDEN",
      buffer_before_minutes: 0,
      buffer_after_minutes: 0,
      min_notice_minutes: null,
      max_advance_days: null,
      online_bookable: true,
    });
    const foreignLocation = await makeRecord("location", {
      name: "Other site",
      kind: "PHYSICAL",
      description: null,
      timezone_override: "UTC",
    });
    assert.deepEqual(
      success(await send("creation_customers", { search: fc, after_id: null })),
      [],
    );
    for (const [key, value] of Object.entries({
      customer: fc,
      service: foreignService,
      location: foreignLocation,
      practitioner: foreign.practitioner,
    })) {
      const wrong = await send("creation_review", {
          ...assignment(at(2)),
          [key]: value,
        }),
        unknown = await send("creation_review", {
          ...assignment(at(2)),
          [key]: randomUUID(),
        });
      assert.deepEqual(
        [wrong.status, wrong.v.message],
        [unknown.status, unknown.v.message],
      );
      assert.ok(wrong.status >= 400);
    }
    for (const [k, x] of Object.entries(ids)) {
      assert.ok(x);
      const missing = await send("creation_review", {
        ...assignment(at(2)),
        [k]: randomUUID(),
      });
      assert.ok(missing.status >= 400);
    }
    const stale = await cmd(at(3));
    refused(
      await send("creation_review", assignment(at(3) + 60000)),
      "unavailable_start",
    );
    const clock = sql(
      "select pg_get_functiondef('reserve_internal.operator_commit_time()'::regprocedure)",
    );
    const issued = Number(stale.review.split(".")[0]);
    try {
      const earliest = at(3) - (await offer(at(3))).notice_minutes * 60000;
      await fixedCommitClock(async () => {
        await offer(at(3));
      }, earliest);
      await fixedCommitClock(
        async () =>
          refused(
            await send("creation_review", assignment(at(3))),
            "booking_window",
          ),
        earliest + 1,
      );
      await fixedCommitClock(
        async () => refused(await commit(stale), "offer_changed"),
        (issued + 601) * 1000,
      );
    } finally {
      sql(clock);
    }
    await f.services[0].save({ max_advance_days: 1 });
    refused(await commit(stale), "booking_window");
    await f.services[0].save({ max_advance_days: null });
    await f.services[0].save({
      price_minor_units: 12345,
      currency_override: "USD",
    });
    const priced = await cmd(at(3));
    await f.services[0].save({ currency_override: "ZAR" });
    refused(await commit(priced), "offer_changed");
    await f.services[0].save({
      price_minor_units: null,
      currency_override: null,
    });
    for (const [field, value] of [
      ["price_minor_units", 12345],
      ["duration_minutes", 45],
      ["buffer_before_minutes", 5],
      ["buffer_after_minutes", 5],
    ]) {
      await f.services[0].save({ [field]: value });
      refused(await commit(stale), "offer_changed");
      await f.services[0].save({
        [field]:
          field === "price_minor_units"
            ? null
            : field === "duration_minutes"
              ? 30
              : 0,
      });
    }
    for (const [table, subject] of [
      ["staff_members", practitioner],
      ["locations", location],
      ["services", service],
    ]) {
      txn(
        `update reserve_internal.${table} set status='INACTIVE' where id='${subject}'`,
      );
      assert.ok((await commit(stale)).status >= 400);
      txn(
        `update reserve_internal.${table} set status='ACTIVE' where id='${subject}'`,
      );
    }
    txn(
      `update reserve_internal.eligibility_links set enabled=false where tenant_id='${target}' and kind='STAFF_SERVICE'`,
    );
    refused(await commit(stale), "ineligible");
    txn(
      `update reserve_internal.eligibility_links set enabled=true where tenant_id='${target}' and kind='STAFF_SERVICE'`,
    );
    for (const [table, field] of [
      ["operator_booking_policies", "external_busy_required"],
      ["operator_booking_locations", "capacity_required"],
      ["operator_booking_locations", "hours_required"],
      ["operator_booking_services", "resources_required"],
    ]) {
      txn(
        `update reserve_internal.${table} set ${field}=true where tenant_id='${target}'`,
      );
      refused(await send("creation_day", base), "required_source_unavailable");
      refused(await commit(stale), "required_source_unavailable");
      txn(
        `update reserve_internal.${table} set ${field}=false where tenant_id='${target}'`,
      );
    }
    const exception = {
      practitioner,
      entry: randomUUID(),
      location: null,
      on_date: "2026-11-03",
      opens: null,
      closes: null,
    };
    await f.write("save_dated_exception", {
      ...exception,
      expected: 0,
      cancel: false,
    });
    refused(await commit(stale), "unavailable_start");
    await f.write("save_dated_exception", {
      ...exception,
      expected: 1,
      cancel: true,
    });
    const item = randomUUID();
    txn(`insert into reserve_internal.booking_form_items(tenant_id,id,family) values('${target}','${item}','policy');
 insert into reserve_internal.booking_form_revisions(tenant_id,item_id,family,revision,service_id,kind,wording,required) values('${target}','${item}','policy',1,'${service}','required_consent','Synthetic consent',true);
 update reserve_internal.booking_form_items set published_revision=1 where id='${item}'`);
    refused(await commit(stale), "evidence_required");
    txn(
      `update reserve_internal.booking_form_items set archived=true where id='${item}'`,
    );
    assert.deepEqual(records(target), before);
    for (const table of [
      "operator_booking_requests",
      "appointments",
      "appointment_history",
      "booking_participants",
      "appointment_outbox",
    ]) {
      txn(`create function reserve_internal.creation_abort() returns trigger language plpgsql as $$begin raise exception 'synthetic';end$$;
   create trigger abort_creation before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.creation_abort()`);
      try {
        refused(await commit(d), "transaction_unavailable");
        assert.deepEqual(records(target), before);
      } finally {
        txn(
          `drop trigger abort_creation on reserve_internal.${table};drop function reserve_internal.creation_abort()`,
        );
      }
    }
    const both = await Promise.all([commit(d), commit(d)]),
      receipt = success(both[0]);
    assert.deepEqual(success(both[1]), receipt);
    assert.deepEqual(success(await commit(d, true)), receipt);
    for (const delta of [
      { customer: twin },
      { start_ms: at(2, 10) },
      { service: randomUUID() },
      { location: randomUUID() },
      { practitioner: randomUUID() },
      { review: d.review.slice(0, -1) + (d.review.endsWith("a") ? "b" : "a") },
    ]) {
      refused(await commit({ ...d, ...delta }, true), "idempotency_conflict");
    }
    const a = records(target);
    assert.deepEqual(
      [
        a.appointments.length,
        a.appointment_history.length,
        a.booking_participants.length,
        a.operator_booking_requests.length,
        a.appointment_outbox.length,
      ],
      [1, 1, 1, 1, 1],
    );
    assert.deepEqual(
      [
        a.appointments[0].actor_user_id,
        a.appointments[0].status,
        a.appointments[0].confirmation,
        a.appointments[0].booking_source,
        a.booking_participants[0].customer_id,
        a.appointment_outbox[0].event_type,
      ],
      [
        f.owner.id,
        "SCHEDULED",
        "NOT_REQUIRED",
        "ADMIN",
        customer,
        "appointment.created",
      ],
    );
    for (const [rev, state] of [
      "CHECKED_IN",
      "IN_PROGRESS",
      "COMPLETED",
    ].entries()) {
      const change = await f.change(
        f.status(receipt.appointment_id, rev + 1, state),
      );
      assert.ok(change.ok, JSON.stringify(change));
    }
    assert.deepEqual(success(await commit(d, true)), receipt);
    assert.equal(records(target).appointment_history.length, 4);
    const race = await cmd(at(4));
    const pair = await Promise.all([
      commit(race),
      commit({ ...race, request_key: randomUUID() }),
    ]);
    assert.equal(pair.filter((r) => r.status === 200).length, 1);
    refused(
      pair.find((r) => r.status !== 200),
      "capacity_conflict",
    );
    const conflicting = await cmd(at(5, 10)),
      overlap = await cmd(at(5, 10) + 900000);
    success(await commit(conflicting));
    refused(await commit(overlap), "capacity_conflict");
    await f.setZone("America/New_York");
    const dst = await f.add();
    for (const [date, hours] of [
      ["2026-03-08", ["06:45", "07:00"]],
      ["2026-11-01", ["05:15", "06:15"]],
    ]) {
      const list = success(
        await send("creation_day", {
          ...ids,
          practitioner: dst,
          on_date: date,
        }),
      );
      assert.equal(list.timezone, "America/New_York");
      assert.ok(list.starts.length);
      const instant = (hm) => Date.parse(date + "T" + hm + "Z");
      assert.ok(!list.starts.includes(instant(hours[0])));
      assert.equal(
        list.starts.includes(instant(hours[1])),
        date.includes("03-08"),
      );
    }
    const revoked = await authorize(f.client, f.owner.token);
    await revokeSession(revoked);
    refused(await commit(d, true, revoked), "unauthorized");
    withdrawClient(f.client);
    try {
      refused(await commit(d, true), "unauthorized");
      refused(await commit(stale), "unauthorized");
    } finally {
      approveClient(f.client);
    }
    console.log(
      "PASS reviewed creation authority, protected choices and commercial terms, evidence rejection, atomic records, independent reader, five rollback boundaries, competing creates, receipt recovery, completion history and withdrawal",
    );
    const samples = new Map();
    const measure = async (name, i, run) => {
      const begin = performance.now(),
        result = await run(),
        ms = performance.now() - begin;
      if (i >= 2) {
        if (!samples.has(name)) samples.set(name, []);
        samples.get(name).push({ ms, retries: result.retries });
      }
      return result;
    };
    for (let i = 0; i < 32; i++) {
      success(
        await measure("customer", i, () => send("creation_customers", lookup)),
      );
      for (const [name, s, l] of [
        ["services", null, null],
        ["locations", service, null],
        ["practitioners", service, location],
      ])
        success(
          await measure(name, i, () =>
            send("creation_choices", {
              service: s,
              location: l,
              after_id: null,
            }),
          ),
        );
      success(await measure("day", i, () => send("creation_day", base)));
      const ms = at(10 + i, 9),
        proposal = success(
          await measure("review", i, () =>
            send("creation_review", assignment(ms)),
          ),
        );
      const request = {
        ...assignment(ms),
        request_key: randomUUID(),
        review: proposal.review,
      };
      success(await measure("commit", i, () => commit(request)));
      refused(
        await measure("conflict", i, () =>
          commit({ ...request, request_key: randomUUID() }),
        ),
        "capacity_conflict",
      );
      success(await measure("recovery", i, () => commit(request, true)));
    }
    for (const [name, v] of samples) {
      const ms = v.map((x) => x.ms).sort((a, b) => a - b);
      console.log(
        "Creation benchmark",
        JSON.stringify({
          name,
          n: 30,
          warmups: 2,
          median: (ms[14] + ms[15]) / 2,
          p95: ms[28],
          max: ms[29],
          timeouts: 0,
          retries: v.reduce((n, x) => n + x.retries, 0),
        }),
      );
    }
  }),
);
