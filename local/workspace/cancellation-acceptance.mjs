import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { sql, rpc } from "../practitioner-schedules/fixture.mjs";
import { verifyUncommittedRelease } from "./completion-acceptance.mjs";

export async function verifyCancellation({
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
}) {
  const scheduled = () =>
    sql(
      `select id from reserve_internal.appointments where tenant_id='${target}' and status='SCHEDULED' and revision=1 and confirmation='PENDING' order by start_ms,id limit 1`,
    );
  const pending = scheduled();
  await verifyUncommittedRelease({
    pending,
    input: args(pending, 1),
    target,
    token,
    invoke,
    row,
    evidence,
  });
  const durable = evidence(decision.booking);
  for (const lookup of [true, false]) {
    for (const changed of [
      { reason: "OTHER" },
      { booking: randomUUID() },
      { expected: 3 },
    ]) {
      assert.equal(
        (await invoke(token, { ...decision, ...changed }, lookup)).body.message,
        "idempotency_conflict",
      );
    }
    for (const reason of [null, "", "free text"])
      assert.equal(
        (await invoke(token, { ...decision, reason }, lookup)).status,
        400,
      );
  }
  assert.equal(evidence(decision.booking), durable);
  caps("appointments.read_all", "appointments.cancel_all");
  assert.equal((await rpc(peer, delegate, peerReceipt)).status, 403);
  assert.equal((await invoke(peer, peerReceipt, true)).status, 403);
  caps("tenant.read", "appointments.read_all", "appointments.cancel_all");
  // Prove a custom cancellation-only role can submit and recover all four reasons.
  for (const [reason, confirmation] of [
    ["CUSTOMER_REQUEST", "PENDING"],
    ["OTHER", "NOT_REQUIRED"],
    ["BUSINESS_REQUEST", "CONFIRMED"],
    ["DUPLICATE", "DECLINED"],
  ]) {
    const id = scheduled();
    if (confirmation !== "PENDING")
      txn(
        `update reserve_internal.appointments set confirmation='${confirmation}',revision=revision+1 where id='${id}'`,
      );
    const input = { ...args(id, row(id).revision), reason };
    const success = await invoke(peer, input);
    assert.equal(success.status, 200);
    assert.deepEqual(await invoke(peer, input, true), success);
    assert.deepEqual(await invoke(peer, input), success);
    assert.equal(JSON.parse(evidence(id))[2].at(-1).reason, reason);
    assert.equal(row(id).confirmation, confirmation);
  }
  for (const other of ["confirm_pending_appointment", "check_in_appointment"]) {
    const id = scheduled(),
      input = args(id, 1);
    const alternate = {
      target,
      booking: id,
      expected: 1,
      request_key: randomUUID(),
    };
    const results = await Promise.all([
      invoke(peer, input),
      invoke(token, alternate, false, other),
    ]);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
    const [visit, history, receipts, outbox] = JSON.parse(evidence(id));
    assert.deepEqual(
      [visit.revision, history.length, receipts.length, outbox.length],
      [2, 2, 1, 1],
    );
  }
}
