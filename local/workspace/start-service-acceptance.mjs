import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { sql } from "../practitioner-schedules/fixture.mjs";

export async function verifyStartService({
  target,
  token,
  peer,
  invoke,
  args,
  txn,
  row,
  evidence,
}) {
  const scheduled = () =>
    sql(
      `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and revision=1 order by start_ms,id limit 1`,
    );
  const checkIn = "check_in_appointment",
    start = "start_service_appointment";
  const claims = JSON.stringify(
    JSON.parse(Buffer.from(token.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  const booking = scheduled(),
    arrival = args(booking, 1);
  const checked = await invoke(token, arrival, false, checkIn);
  assert.equal(checked.status, 200);
  const service = args(booking, 2),
    begun = await invoke(token, service);
  assert.equal(begun.status, 200);
  assert.equal(begun.body.target_status, "IN_PROGRESS");
  const committed = evidence(booking);
  for (const [wrong, input] of [
    [start, arrival],
    [checkIn, service],
  ]) {
    for (const lookup of [false, true]) {
      const denied = await invoke(token, input, lookup, wrong);
      assert.equal(denied.status, 409);
      assert.equal(denied.body.message, "idempotency_conflict");
      // Verify the private delegate also checks the original target in the receipt.
      sql(`begin isolation level serializable; set local role authenticated; set local request.jwt.claims='${claims}';
        do $$begin
          perform reserve_internal.${wrong}('${target}','${booking}',${input.expected},'${input.request_key}',${lookup});
          raise exception 'Expected a fingerprint conflict';
        exception when sqlstate 'PT409' then if sqlerrm <> 'idempotency_conflict' then raise; end if; end$$;rollback`);
    }
  }
  for (const lookup of [false, true])
    assert.deepEqual(await invoke(token, arrival, lookup, checkIn), checked);
  assert.equal(evidence(booking), committed);
  for (const state of [
    "SCHEDULED",
    "IN_PROGRESS",
    "COMPLETED",
    "CANCELLED",
    "NO_SHOW",
  ]) {
    const id = scheduled();
    if (state === "IN_PROGRESS")
      assert.equal(
        (await invoke(token, args(id, 1), false, checkIn)).status,
        200,
      );
    if (state !== "SCHEDULED")
      txn(
        `update reserve_internal.appointments set status='${state}',revision=revision+1 where id='${id}'`,
      );
    const before = evidence(id);
    assert.equal(
      (await invoke(token, args(id, row(id).revision))).body.message,
      "invalid_state",
    );
    assert.equal(evidence(id), before);
    if (state === "SCHEDULED")
      assert.equal(
        (await invoke(token, args(id, 1), false, checkIn)).status,
        200,
      );
  }
  for (const confirmation of [
    "NOT_REQUIRED",
    "PENDING",
    "CONFIRMED",
    "DECLINED",
  ]) {
    const id = scheduled();
    txn(
      `update reserve_internal.appointments set status='CHECKED_IN',confirmation='${confirmation}',revision=2 where id='${id}'`,
    );
    assert.equal((await invoke(token, args(id, 2))).status, 200);
    assert.equal(row(id).confirmation, confirmation);
  }
  const id = scheduled();
  txn(
    `update reserve_internal.appointments set status='CHECKED_IN',confirmation='PENDING',revision=2 where id='${id}'`,
  );
  const mixed = await Promise.all([
    invoke(token, args(id, 2)),
    invoke(peer, args(id, 2), false, "confirm_pending_appointment"),
  ]);
  assert.deepEqual(mixed.map((r) => r.status).sort(), [200, 409]);
  assert.equal(row(id).revision, 3);
  const [, history, receipts, outbox] = JSON.parse(evidence(id));
  assert.deepEqual([history.length, receipts.length, outbox.length], [3, 1, 1]);
}
