import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { performance } from "node:perf_hooks";
import {
  authorize,
  signIn,
  ok,
  rpc,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";

export async function qualifySeries({
  client,
  post,
  gateway,
  settle,
  a,
  b,
  permit,
  commit,
  lifecycle,
  retryConfirmedRollback,
}) {
  const target = a.target;
  const day = (n) =>
    new Date(Date.parse(a.date) + n * 86400000).toISOString().slice(0, 10);
  const weekday = (n) => new Date(day(n)).getUTCDay() || 7;
  const base = {
    kind: "create",
    customer: a.ids.customer,
    service: a.services[1],
    location: a.location,
    practitioner: a.practitioner,
    first: day(2),
    last: day(9),
    time: "13:15",
    weeks: 1,
    weekdays: [1, 2, 3, 4, 5, 6, 7],
    timezone: "Africa/Johannesburg",
  };
  const call = (operation_key, action, input = {}, actor = a.first) =>
    rpc(actor.access, "series_plan", { target, operation_key, action, input });
  const plan = async (input) => ok(await call(randomUUID(), "preview", input));
  const accept = async (preview) =>
    ok(await call(preview.key, "accept", { acknowledge: true }));
  const recover = async (preview) => ok(await call(preview.key, "recover"));
  const createArgs = (step) => {
    const decision = { ...step.decision };
    delete decision.minutes;
    return { ...decision, target, request_key: step.key, receipt_only: false };
  };
  const create = async (step) => {
    const args = createArgs(step);
    return retryConfirmedRollback(
      a,
      "commit_creation",
      args,
      await permit(a, args),
    );
  };
  const mutate = async (step, kind) => {
    const body = { ...step.decision, request_key: step.key };
    delete body.minutes;
    delete body.original_ms;
    const command =
      kind === "move"
        ? "move_scheduled_appointment"
        : "cancel_scheduled_appointment";
    const args = { ...body, target, receipt_only: false };
    return retryConfirmedRollback(
      a,
      command,
      args,
      await permit(a, args, command),
    );
  };
  assert.equal(
    sql(
      "select reserve_internal.series_instant('2027-03-14 02:30','America/New_York') is null and reserve_internal.series_instant('2027-11-07 01:30','America/New_York') is null and reserve_internal.series_instant('2027-03-15 13:00','America/New_York')-reserve_internal.series_instant('2027-03-08 13:00','America/New_York')=601200000",
    ),
    "t",
  );
  assert.equal(
    (await call(randomUUID(), "preview", { ...base, last: day(10) })).status,
    409,
  );
  const fortnight = await plan({
    ...base,
    last: day(30),
    weeks: 2,
    weekdays: [weekday(2)],
  });
  assert.deepEqual(
    fortnight.items.map((s) => s.day),
    [day(2), day(16), day(30)],
  );
  for (const n of [13, 14])
    await a.manage("save_dated_exception", {
      entry: randomUUID(),
      practitioner: n === 13 ? a.practitioner : null,
      location: n === 14 ? a.location : null,
      on_date: day(n),
      opens: null,
      closes: null,
      expected: 0,
      cancel: false,
    });
  const partial = await plan({ ...base, first: day(12), last: day(14) });
  assert.deepEqual(
    partial.items.map((s) => !!s.conflict),
    [false, true, true],
  );
  assert.equal(
    (await call(partial.key, "accept", { acknowledge: false })).status,
    409,
  );
  const selected = await accept(partial);
  await create(selected.items[0]);
  assert.equal(
    (await recover(partial)).items.filter((s) => s.appointment).length,
    1,
  );
  const t = performance.now();
  const preview = await plan(base);
  const previewMs = performance.now() - t;
  assert.equal(preview.items.length, 8);
  assert.ok(
    preview.items.every((s) => !s.key && s.decision?.minutes === 120),
    JSON.stringify(preview.items.map((s) => s.conflict)),
  );
  assert.equal((await call(preview.key, "recover", {}, b.first)).ok, false);
  assert.equal(
    (await call(preview.key, "preview", { ...base, time: "09:00" })).status,
    409,
  );
  const confirmed = await accept(preview);
  assert.deepEqual(await accept(preview), confirmed);
  const times = [];
  for (const step of confirmed.items) {
    const started = performance.now();
    const receipt = await create(step);
    times.push(Math.round(performance.now() - started));
    assert.ok(receipt.appointment_id);
  }
  const saved = await recover(confirmed);
  const ids = saved.items.map((s) => uuid(s.appointment));
  assert.equal(new Set(ids).size, 8);
  const replay = await a.call(a.first, "commit_creation", {
    ...createArgs(confirmed.items[0]),
    receipt_only: true,
  });
  assert.equal(replay.appointment_id, ids[0]);
  assert.equal((await create(confirmed.items[0])).appointment_id, ids[0]);
  const overlap = await plan({ ...base, service: a.service, time: "15:15" });
  assert.ok(overlap.items.every((item) => item.conflict));
  console.log(
    "PASS eight two-hour occurrences, original-key recovery, weekly and fortnightly boundaries, DST, closures, absences and buffers",
    JSON.stringify({
      preview_ms: Math.round(previewMs),
      serial_ms: times,
      total_ms: times.reduce((n, v) => n + v, 0),
    }),
  );
  let rev = 1;
  for (const command of [
    "confirm_pending_appointment",
    "check_in_appointment",
    "start_service_appointment",
    "complete_service_appointment",
  ]) {
    rev = (await lifecycle(a, command, { booking: ids[0], expected: rev }))
      .revision;
  }
  await lifecycle(a, "cancel_scheduled_appointment", {
    booking: ids[1],
    expected: 1,
    reason: "OTHER",
  });
  const singleMove = await a.call(a.first, "named_move_day", {
    target,
    booking: ids[2],
    expected: 1,
    on_date: day(5),
    destination: a.practitioner,
  });
  await lifecycle(a, "move_scheduled_appointment", {
    booking: ids[2],
    expected: 1,
    service: base.service,
    location: base.location,
    practitioner: base.practitioner,
    start_ms: singleMove.starts[0],
    review: singleMove.review,
  });
  const change = {
    kind: "move",
    scope: "future",
    booking: ids[5],
    shift: 0,
    time: "09:00",
    timezone: base.timezone,
  };
  // The individually moved third visit and fourth visit now share one day.
  const collision = await plan({ ...change, booking: ids[2], shift: 1 });
  assert.deepEqual(
    collision.items.slice(0, 2).map((x) => [x.position, x.conflict]),
    [
      [3, null],
      [4, "series_overlap"],
    ],
  );
  assert.notEqual(collision.items[0].original, collision.items[1].original);
  assert.equal(collision.items[0].proposed, collision.items[1].proposed);
  assert.deepEqual((await recover(collision)).items, collision.items);
  console.log("PASS buffered destination collision in original visit order");
  const move = await accept(await plan(change));
  assert.equal(move.items.length, 3);
  for (const step of move.items) await mutate(step, "move");
  assert.ok((await recover(move)).items.every((s) => s.appointment));
  const tags = await ok(await call(null, "tags", ids));
  assert.equal(tags[ids[1]].exception, true);
  assert.equal(tags[ids[5]].exception, true);
  assert.equal(tags[ids[2]].exception, true);
  assert.equal(tags[ids[3]].exception, false);
  for (const scope of ["future", "remaining"]) {
    const batch = await accept(
      await plan({
        kind: "cancel",
        scope,
        booking: ids[6],
        timezone: base.timezone,
      }),
    );
    const eligible = batch.items.filter((s) => !s.conflict);
    assert.equal(eligible.length, scope === "future" ? 2 : 4);
    for (const step of eligible) await mutate(step, "cancel");
  }
  assert.equal(
    sql(
      "select status from reserve_internal.appointments where id='" +
        ids[0] +
        "'",
    ),
    "COMPLETED",
  );
  assert.equal(
    sql(
      "select count(*) from reserve_internal.appointments where id=any('{" +
        ids.join(",") +
        "}'::uuid[]) and status='CANCELLED'",
    ),
    "7",
  );
  console.log(
    "PASS series changes, individual exception, preserved completion, remaining and future cancellation.",
  );
  async function interrupt(p) {
    const operation_key = randomUUID();
    const { service, location, practitioner, customer } = p.ids;
    const input = {
      ...base,
      service,
      location,
      practitioner,
      customer,
      first: day(36),
      last: day(37),
    };
    const invoke = (action, input) =>
      rpc(p.first.access, "series_plan", {
        target: p.target,
        operation_key,
        action,
        input,
      });
    await ok(await invoke("preview", input));
    const pair = await ok(await invoke("accept", { acknowledge: true }));
    const [first, second] = pair.items.map((step) => ({
      ...createArgs(step),
      target: p.target,
    }));
    const booked = await retryConfirmedRollback(
      p,
      "commit_creation",
      first,
      await permit(p, first),
    );
    return async (reason) => {
      await assert.rejects(permit(p, second));
      assert.equal(
        sql(
          "select count(*) from reserve_internal.operator_booking_requests where tenant_id='" +
            uuid(p.target) +
            "' and request_key in ('" +
            uuid(first.request_key) +
            "','" +
            uuid(second.request_key) +
            "')",
        ),
        "1",
      );
      assert.equal(
        sql(
          "select status from reserve_internal.appointments where id='" +
            uuid(booked.appointment_id) +
            "'",
        ),
        "SCHEDULED",
      );
      console.log(
        "PASS interrupted creation, first visit preserved and second dispatch denied during " +
          reason,
      );
    };
  }
  const suspended = await interrupt(a),
    expired = await interrupt(b);
  const triple = async (n) =>
    accept(await plan({ ...base, first: day(n), last: day(n + 2) }));
  const stop = async (op) => ok(await call(op.key, "stop", { confirm: true }));
  const failure = async (step, kind, clock, code) => {
    const command =
      kind === "create"
        ? "commit_creation"
        : kind === "move"
          ? "move_scheduled_appointment"
          : "cancel_scheduled_appointment";
    const args =
      kind === "create"
        ? createArgs(step)
        : {
            ...step.decision,
            request_key: step.key,
            target,
            receipt_only: false,
          };
    delete args.minutes;
    delete args.original_ms;
    const original =
      clock &&
      sql(
        "select pg_get_functiondef('reserve_internal." +
          clock +
          "()'::regprocedure)",
      );
    try {
      if (clock)
        sql(
          "create or replace function reserve_internal." +
            clock +
            "() returns timestamptz language sql stable security invoker set search_path='' as $$select statement_timestamp()+interval '11 minutes'$$",
        );
      const rejected = await post(a, command, args, {
        "X-Reserve-Permit": await permit(a, args, command),
      });
      assert.equal(rejected.ok, false);
      const error = await rejected.json();
      if (code) assert.equal(error.message, code);
      console.log("PASS original request denied", kind, error.message);
    } finally {
      if (clock) sql(original);
    }
    await ok(
      await post(
        a,
        "desk_dispatch",
        {
          target,
          command_name: command,
          operation_key: step.key,
          deadline_ms: Date.now() + 4500,
          recovery: true,
        },
        { "X-Reserve-Installation": gateway },
      ),
    );
    assert.equal(
      (await a.call(a.first, command, { ...args, receipt_only: true }))
        .recorded,
      false,
    );
  };
  async function verifyStop(op) {
    const before = await recover(op);
    assert.deepEqual(
      before.items.map((x) => !!x.appointment),
      [true, false, false],
    );
    assert.equal((await call(op.key, "stop", { confirm: false })).ok, false);
    const stopped = await stop(op);
    assert.deepEqual(
      stopped.items.map((x) => x.stopped),
      [false, true, true],
    );
    assert.equal(stopped.series, op.series);
    assert.equal(stopped.items[0].appointment, before.items[0].appointment);
    assert.deepEqual(await stop(op), stopped);
    assert.equal(
      (await call(op.key, "accept", { acknowledge: true })).status,
      409,
    );
    return stopped;
  }
  const delayed = await triple(15);
  const booked = await create(delayed.items[0]);
  const laterCancel = {
    kind: "cancel",
    booking: booked.appointment_id,
    scope: "remaining",
    timezone: base.timezone,
  };
  assert.equal((await call(randomUUID(), "preview", laterCancel)).status, 409);
  await failure(
    delayed.items[1],
    "create",
    "operator_commit_time",
    "offer_changed",
  );
  const late = createArgs(delayed.items[2]);
  const latePermit = await permit(a, late);
  const stopped = await verifyStop(delayed);
  const signedIn = { access: await authorize(client, await signIn(a.first)) };
  assert.deepEqual(
    await ok(await call(delayed.key, "recover", {}, signedIn)),
    stopped,
  );
  assert.equal((await call(delayed.key, "recover", {}, a.second)).ok, false);
  assert.equal((await commit(a, late, latePermit)).ok, false);
  await settle(a, late.request_key);
  const remaining = await accept(await plan(laterCancel));
  assert.equal(remaining.items.length, 1);
  await mutate(remaining.items[0], "cancel");
  assert.equal(
    (await recover(delayed)).items[0].appointment,
    booked.appointment_id,
  );
  const contested = await triple(21);
  await create(contested.items[0]);
  await create({ ...contested.items[1], key: randomUUID() });
  await failure(contested.items[1], "create");
  await verifyStop(contested);
  const group = await triple(28);
  for (const s of group.items) await create(s);
  const members = (await recover(group)).items.map((x) => x.appointment);
  const futureMove = await accept(
    await plan({ ...change, booking: members[0] }),
  );
  await mutate(futureMove.items[0], "move");
  await failure(
    futureMove.items[1],
    "move",
    "booking_evaluation_time",
    "preview_changed",
  );
  await verifyStop(futureMove);
  const futureCancel = await accept(
    await plan({ ...laterCancel, booking: members[0] }),
  );
  await mutate(futureCancel.items[0], "cancel");
  await lifecycle(a, "confirm_pending_appointment", {
    booking: members[1],
    expected: 1,
  });
  await failure(futureCancel.items[1], "cancel");
  await verifyStop(futureCancel);
  assert.equal(
    sql(
      "select revision from reserve_internal.appointments where id='" +
        uuid(members[2]) +
        "'",
    ),
    "1",
  );
  console.log(
    "PASS settled remainders, denied stale tabs and delayed permit, reauthentication, same-tenant actor isolation, expired reviews, competing booking and changed revision.",
  );
  // Narrow one synthetic receptionist's real role, preserving the system catalogue.
  const restricted = randomUUID();
  const member = uuid(
    sql(`select distinct mr.membership_id from reserve.membership_roles mr
    join reserve.memberships m on m.id=mr.membership_id join reserve.roles r on r.id=mr.role_id
    join reserve_internal.series_plans p on p.tenant=m.tenant_id and p.actor=m.user_id
    where p.operation_id='${uuid(group.key)}' and r.code='reception'`),
  );
  sql(`begin isolation level serializable;
    insert into reserve.roles(id,kind,tenant_id,code,display_name)
    values ('${restricted}','CUSTOM','${uuid(target)}','series_test','Synthetic mutation recovery');
    insert into reserve.role_permissions select '${restricted}',permission_code
      from reserve.role_permissions where role_id=(select id from reserve.roles where code='reception')
      and permission_code not in ('appointments.create','appointments.cancel_all','customers.read_all');
    with previous as (delete from reserve.membership_roles where membership_id='${member}' and
      role_id=(select id from reserve.roles where code='reception') returning membership_id,assigned_at)
    insert into reserve.membership_roles(membership_id,role_id,assigned_at)
      select membership_id,'${restricted}',assigned_at from previous; commit;`);
  try {
    assert.equal((await call(group.key, "recover")).ok, false);
    const limitedMove = await recover(futureMove);
    assert.equal(limitedMove.kind, "move");
    assert.ok(limitedMove.items.every((step) => step.customer === null));
    assert.equal((await call(futureCancel.key, "recover")).ok, false);
    sql(`begin isolation level serializable;
      delete from reserve.role_permissions where role_id='${restricted}' and permission_code='appointments.update_all';
      insert into reserve.role_permissions values('${restricted}','appointments.cancel_all'); commit;`);
    assert.equal((await call(futureMove.key, "recover")).ok, false);
    const limitedCancel = await recover(futureCancel);
    assert.equal(limitedCancel.kind, "cancel");
    assert.ok(limitedCancel.items.every((step) => step.customer === null));
    console.log(
      "PASS move and cancellation recovery require their respective live capabilities without creation.",
    );
  } finally {
    sql(`begin isolation level serializable;
      with previous as (delete from reserve.membership_roles where membership_id='${member}'
        and role_id='${restricted}' returning membership_id,assigned_at)
      insert into reserve.membership_roles(membership_id,role_id,assigned_at)
        select membership_id,(select id from reserve.roles where code='reception'),assigned_at from previous;
      delete from reserve.role_permissions where role_id='${restricted}';
      delete from reserve.roles where id='${restricted}'; commit;`);
  }
  const raceInput = { ...base, first: day(19), last: day(20) };
  const race = await accept(await plan(raceInput));
  const competing = await accept(await plan(raceInput));
  const one = createArgs(race.items[0]),
    other = createArgs(competing.items[0]);
  const single = { ...other, request_key: randomUUID() };
  const results = await Promise.allSettled(
    [one, other, single].map(async (args) =>
      ok(await commit(a, args, await permit(a, args))),
    ),
  );
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        uuid(target) +
        "' and start_ms=" +
        one.start_ms,
    ),
    "1",
  );
  const wrong = { ...createArgs(race.items[1]), customer: a.customers[1] };
  const { review } = await a.call(a.first, "creation_review", {
    ...a.ids,
    customer: wrong.customer,
    service: wrong.service,
    start_ms: wrong.start_ms,
  });
  wrong.review = review;
  const rejected = await commit(a, wrong, await permit(a, wrong));
  assert.equal(rejected.ok, false);
  assert.equal(
    sql(
      "select count(*) from reserve_internal.operator_booking_requests where request_key='" +
        uuid(wrong.request_key) +
        "'",
    ),
    "0",
  );
  console.log(
    "PASS competing series and independent booking, altered child rolled back.",
  );
  return { pending: createArgs(race.items[1]), suspended, expired };
}
