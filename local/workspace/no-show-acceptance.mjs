import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { Buffer } from "node:buffer";
import console from "node:console";
import {
  ok,
  rpc,
  sql,
  withFixtureClock,
} from "../practitioner-schedules/fixture.mjs";
import { verifyUncommittedRelease } from "./completion-acceptance.mjs";

export async function verifyNoShow({
  target,
  token,
  peer,
  invoke,
  args,
  row,
  evidence,
  decision,
}) {
  const scheduled = () =>
    sql(
      `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and revision=1 order by start_ms,id limit 1`,
    );
  const settings = () => rpc(token, "read_no_show_grace", { target }).then(ok);
  const save = (minutes, expected) =>
    rpc(token, "save_no_show_grace", { target, minutes, expected });
  const config = await settings();
  assert.equal(config.no_show_grace_minutes, 15);
  assert.equal(
    (
      await rpc(peer, "save_no_show_grace", {
        target,
        minutes: 0,
        expected: config.revision,
      })
    ).status,
    403,
  );
  for (const minutes of [-1, 1441, null])
    assert.equal((await save(minutes, config.revision)).status, 400);
  const claims = JSON.stringify(
    JSON.parse(Buffer.from(token.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  function privateRefusal(fn, input, last, message) {
    sql(`begin isolation level serializable; set local role authenticated; set local request.jwt.claims='${claims}';
      do $$begin perform reserve_internal.${fn}('${target}','${input.booking}',${input.expected},'${input.request_key}',${last});raise exception 'Expected refusal';
      exception when sqlstate 'PT409' then if sqlerrm<>'${message}' then raise;end if;end$$;rollback`);
  }
  const pending = scheduled(),
    input = args(pending),
    at = Number(row(pending).start_ms),
    original = evidence(pending);
  const detail = () =>
    rpc(token, "appointment_detail", { target, booking: pending }).then(ok);
  async function indicator(id) {
    const visit = row(id);
    const local_day = sql(
      `select (to_timestamp(${visit.start_ms} / 1000.0) at time zone timezone)::date from reserve_internal.tenant_business_settings where tenant_id='${target}'`,
    );
    const page = await ok(
      await rpc(token, "today_agenda", {
        target,
        local_day,
        location: visit.location_id,
        section: "agenda",
        after_start: Number(visit.start_ms),
        after_id: "00000000-0000-0000-0000-000000000000",
      }),
    );
    const item = page.items.find((item) => item.id === id);
    assert.ok(item);
    return item.potentialNoShow === true;
  }
  const legacy = "transition_operator_appointment";
  await withFixtureClock(at - 1, async () => {
    assert.equal((await invoke(token, input)).body.message, "too_early");
    assert.equal((await detail()).noShowEligible, false);
    assert.equal(await indicator(pending), false);
  });
  const times = [];
  await withFixtureClock(at + 900000 - 1, async () => {
    for (let i = 0; i < 32; i++) {
      const then = performance.now();
      assert.equal((await invoke(token, input)).body.message, "too_early");
      times.push(performance.now() - then);
    }
    assert.equal(
      (
        await (
          await rpc(token, legacy, { ...input, new_status: "NO_SHOW" })
        ).json()
      ).message,
      "too_early",
    );
    privateRefusal(legacy, input, "'NO_SHOW'", "too_early");
    privateRefusal("mark_no_show", input, "false", "too_early");
    assert.equal(
      (await invoke(token, { ...input, now_ms: at + 900000 })).status,
      404,
    );
    assert.equal(evidence(pending), original);
  });
  const samples = times.slice(2).sort((a, b) => a - b);
  console.log(
    "No-show benchmark",
    JSON.stringify({
      kind: "too_early",
      warmups: 2,
      samples: samples.length,
      p50: samples[14],
      p95: samples[28],
      worst: samples[29],
    }),
  );
  await withFixtureClock(at + 900000, async () => {
    assert.equal((await detail()).noShowEligible, true);
    assert.equal(await indicator(pending), true);
    await verifyUncommittedRelease({
      noShow: true,
      pending,
      input,
      target,
      token,
      invoke,
      row,
      evidence,
    });
    assert.equal((await invoke(token, input)).body.target_status, "NO_SHOW");
    assert.equal((await detail()).noShowEligible, undefined);
    assert.equal(await indicator(pending), false);
  });
  for (const mode of [false, true]) {
    assert.equal(
      (await invoke(token, { ...input, booking: scheduled() }, mode)).body
        .message,
      "idempotency_conflict",
    );
    for (const fn of [
      "check_in_appointment",
      "start_service_appointment",
      "complete_service_appointment",
    ]) {
      assert.equal(
        (await invoke(token, input, mode, fn)).body.message,
        "idempotency_conflict",
      );
      privateRefusal(fn, input, mode, "idempotency_conflict");
    }
  }
  const chain = scheduled();
  assert.equal(await indicator(chain), true);
  for (const [i, fn] of [
    "check_in_appointment",
    "start_service_appointment",
    "complete_service_appointment",
  ].entries()) {
    const prev = args(chain, i + 1);
    assert.equal((await invoke(token, prev, false, fn)).status, 200);
    assert.equal(await indicator(chain), false);
    for (const mode of [false, true]) {
      assert.equal(
        (await invoke(token, prev, mode)).body.message,
        "idempotency_conflict",
      );
      privateRefusal("mark_no_show", prev, mode, "idempotency_conflict");
    }
    privateRefusal(legacy, prev, "'NO_SHOW'", "idempotency_conflict");
  }
  const max = await ok(await save(1440, config.revision));
  const next = scheduled(),
    instant = Number(row(next).start_ms);
  await withFixtureClock(instant + 900000, async () => {
    const updated = await ok(
      await rpc(token, "appointment_detail", { target, booking: next }),
    );
    assert.deepEqual(
      [updated.noShowGrace, updated.noShowEligible],
      [1440, false],
    );
    assert.equal((await invoke(token, args(next))).body.message, "too_early");
  });
  assert.equal((await save(0, config.revision)).status, 409);
  const zero = await ok(await save(0, max.revision));
  assert.deepEqual(await settings(), zero);
  assert.equal(
    sql(
      `select booking_defaults->>'no_show_grace_minutes' from reserve_internal.tenant_business_settings_changes where tenant_id='${target}' and revision=${zero.revision}`,
    ),
    "0",
  );
  for (const offset of [-1, 0])
    await withFixtureClock(instant + offset, async () => {
      assert.equal(
        (await invoke(token, args(next))).status,
        offset < 0 ? 409 : 200,
      );
      assert.equal((await invoke(token, decision, true)).status, 200);
    });
  await ok(await save(15, zero.revision));
  // Both sides of New York's repeated and skipped hours are absolute instants.
  for (const iso of [
    "2026-03-08T01:55:00-05:00",
    "2026-11-01T01:55:00-04:00",
    "2026-11-01T01:55:00-05:00",
  ]) {
    const epoch = Date.parse(iso);
    for (const offset of [-1, 0, 1])
      await withFixtureClock(epoch + 900000 + offset, async () => {
        assert.equal(
          sql(
            `set timezone='America/New_York'; select reserve_internal.no_show_due(${epoch},15)`,
          ),
          offset < 0 ? "f" : "t",
        );
      });
  }
  for (const other of [
    "check_in_appointment",
    "cancel_scheduled_appointment",
  ]) {
    const booking = scheduled();
    const extra =
      other === "cancel_scheduled_appointment" ? { reason: "OTHER" } : {};
    const results = await Promise.all([
      invoke(peer, args(booking)),
      invoke(token, { ...args(booking), ...extra }, false, other),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    assert.equal(row(booking).revision, 2);
    assert.equal(await indicator(booking), false);
  }
  console.log(
    "PASS no-show real session, policy edits and audit, exact and zero grace, DST, explicit decision, uncommitted capacity, prior and cross-target receipts, mixed races",
  );
}
