import assert from "node:assert/strict";
import pg from "pg";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { ok, rpc, sql } from "../practitioner-schedules/fixture.mjs";

export async function verifyCompletion({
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
  const arrive = "check_in_appointment",
    start = "start_service_appointment",
    finish = "complete_service_appointment",
    confirm = "confirm_pending_appointment";
  async function advance(id) {
    assert.equal((await invoke(token, args(id, 1), false, arrive)).status, 200);
    assert.equal((await invoke(token, args(id, 2), false, start)).status, 200);
  }
  // A separate authenticated reader must still see the original occupancy
  // until the transaction commits, even after the lifecycle delegate returns.
  const pending = scheduled();
  await advance(pending);
  const input = args(pending, 3);
  await verifyUncommittedRelease({
    pending,
    input,
    target,
    token,
    invoke,
    row,
    evidence,
  });
  const id = scheduled(),
    chain = [];
  txn(
    `update reserve_internal.appointments set confirmation='PENDING',revision=revision+1 where id='${id}' and confirmation<>'PENDING'`,
  );
  const initial = row(id).revision;
  for (const [offset, command] of [confirm, arrive, start, finish].entries()) {
    const input = args(id, initial + offset);
    const result = await invoke(token, input, false, command);
    assert.equal(result.status, 200);
    chain.push({ command, input, result });
  }
  const terminal = evidence(id);
  const claims = JSON.stringify(
    JSON.parse(Buffer.from(token.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  for (const { command, input, result } of chain) {
    for (const lookup of [false, true]) {
      assert.deepEqual(await invoke(token, input, lookup, command), result);
      if (command === confirm) continue;
      for (const wrong of [arrive, start, finish].filter(
        (other) =>
          other !== command && (other === finish || command === finish),
      )) {
        assert.equal(
          (await invoke(token, input, lookup, wrong)).body.message,
          "idempotency_conflict",
        );
        sql(`begin isolation level serializable; set local role authenticated; set local request.jwt.claims='${claims}';
          do $$begin perform reserve_internal.${wrong}('${target}','${id}',${input.expected},'${input.request_key}',${lookup});
          raise exception 'Expected conflict'; exception when sqlstate 'PT409' then if sqlerrm<>'idempotency_conflict' then raise; end if; end$$;rollback`);
      }
    }
  }
  const completion = chain.at(-1).input;
  for (const lookup of [false, true])
    assert.equal(
      (await invoke(token, { ...completion, booking: randomUUID() }, lookup))
        .body.message,
      "idempotency_conflict",
    );
  assert.equal(evidence(id), terminal);

  // M4 historically accepts direct completion from SCHEDULED. Only a real
  // IN_PROGRESS source revision can be recovered as a workspace completion.
  const legacy = args(scheduled(), 1);
  assert.equal((await invoke(token, legacy)).body.message, "invalid_state");
  assert.equal(
    (
      await rpc(token, "transition_operator_appointment", {
        ...legacy,
        new_status: "COMPLETED",
      })
    ).status,
    200,
  );
  for (const lookup of [true, false])
    assert.equal(
      (await invoke(token, legacy, lookup)).body.message,
      "idempotency_conflict",
    );
  for (const confirmation of [
    "NOT_REQUIRED",
    "DECLINED",
    "PENDING",
    "CONFIRMED",
  ]) {
    const booking = scheduled();
    await advance(booking);
    if (row(booking).confirmation !== confirmation)
      txn(
        `update reserve_internal.appointments set confirmation='${confirmation}',revision=revision+1 where id='${booking}'`,
      );
    const previous = row(booking);
    assert.equal(
      (await invoke(token, args(booking, previous.revision))).body
        .target_status,
      "COMPLETED",
    );
    assert.equal(row(booking).confirmation, confirmation);
  }
  const mixed = scheduled();
  await advance(mixed);
  if (row(mixed).confirmation !== "PENDING")
    txn(
      `update reserve_internal.appointments set confirmation='PENDING',revision=revision+1 where id='${mixed}'`,
    );
  const revision = row(mixed).revision,
    results = await Promise.all([
      invoke(token, args(mixed, revision)),
      invoke(peer, args(mixed, revision), false, confirm),
    ]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(row(mixed).revision, revision + 1);
}

export async function verifyUncommittedRelease({
  noShow = false,
  pending,
  input,
  target,
  token,
  invoke,
  row,
  evidence,
}) {
  const active = row(pending);
  const history = evidence(pending);
  const client = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  await client.connect();
  try {
    await client.query("begin isolation level serializable");
    await client.query("set local role authenticated");
    await client.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
    ]);
    if (input.reason)
      await client.query(
        "select public.reserve_cancel_scheduled_appointment($1,$2,$3,$4,$5,false)",
        [target, pending, input.expected, input.request_key, input.reason],
      );
    else
      await client.query(
        noShow ? "select public.reserve_mark_no_show($1,$2,$3,$4,false)" : "select public.reserve_complete_service_appointment($1,$2,$3,$4,false)",
        [target, pending, input.expected, input.request_key],
      );
    const occupancy = await ok(
      await rpc(token, "read_appointment_occupancy", {
        target,
        practitioner: active.staff_id,
        from_ms: Number(active.start_ms),
        until_ms: Number(active.start_ms) + 1,
      }),
    );
    assert.equal(occupancy.count, 1);
    assert.deepEqual((await invoke(token, input, true)).body, {
      recorded: false,
    });
    assert.equal(evidence(pending), history);
    await client.query("rollback");
  } finally {
    await client.end();
  }
  assert.equal(evidence(pending), history);
}
