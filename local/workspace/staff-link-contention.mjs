import { prepareDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { rpc, sql } from "../practitioner-schedules/fixture.mjs";

// Keep the first completed statement uncommitted, then observe the second
// backend actually blocked by the first. No sleeps stand in for lock evidence.
function connection() {
  const child = spawn(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_reserve_m32_local",
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "postgres",
    ],
    { windowsHide: true },
  );
  const done = once(child, "close").then(([code]) => code);
  const lines = createInterface({ input: child.stdout });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (s) => (stderr += s));
  return {
    child,
    done,
    lines,
    sqlstate: () => stderr.trim().split(/\s+/).at(-1),
  };
}
async function compete(first, second) {
  const holder = connection(),
    label = "m64_link_" + randomUUID();
  try {
    const ready = once(holder.lines, "line");
    holder.child.stdin.write(
      "set statement_timeout='15s';set application_name='" +
        label +
        "';begin isolation level serializable;" +
        first +
        ";\n\\echo locked\n",
    );
    // Consume the statement result first when establishing via the RPC.
    let [line] = await Promise.race([
      ready,
      holder.done.then(() => {
        throw Error("Holder exited before statement completed");
      }),
    ]);
    if (line !== "locked") {
      assert.ok(JSON.parse(line).link);
    }
    const waiter = connection();
    let output = "";
    waiter.child.stdout.on("data", (part) => (output += part));
    waiter.child.stdin.end(
      "\\set VERBOSITY sqlstate\nset statement_timeout='15s';begin isolation level serializable;" +
        second +
        ";commit;\n",
    );
    let observed = false;
    try {
      for (let i = 0; i < 60; i++) {
        if (
          sql(
            `select exists(select from pg_stat_activity h,pg_stat_activity w where h.application_name='${label}' and h.pid=any(pg_blocking_pids(w.pid)))`,
          ) === "t"
        ) {
          observed = true;
          break;
        }
        if (waiter.child.exitCode !== null) break;
        await delay(25);
      }
      assert.ok(observed, "Expected an independent waiting backend");
    } finally {
      holder.child.stdin.end("commit;\n");
    }
    assert.equal(await holder.done, 0);
    const code = await waiter.done;
    if (code !== 0)
      assert.equal(
        waiter.sqlstate(),
        "40001",
        "Only a retryable serialization conflict is permitted",
      );
    return { retry: code !== 0, output: output.trim() };
  } finally {
    if (!holder.child.stdin.writableEnded)
      holder.child.stdin.end("rollback;\n");
    await holder.done;
  }
}
export async function verifyLinkContention({ token, own, args, member }) {
  const { target, staff, member_user } = args;
  const claims = JSON.stringify(
    JSON.parse(Buffer.from(token.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  const txn = (statement) =>
    sql("begin isolation level serializable;" + statement + ";commit");
  for (const [table, id, terminal, reason] of [
    ["reserve.memberships", member, "REVOKED", "membership_revoked"],
    ["reserve_internal.staff_members", staff, "ARCHIVED", "staff_archived"],
  ]) {
    for (const creationFirst of [true, false]) {
      const decision = { ...args, decision_key: randomUUID() };
      const { creation_key: key } = await prepareDecision(
        token,
        args,
        decision.decision_key,
      );
      const withdraw = `update ${table} set status='${terminal}' where id='${id}'`;
      const establish = `set local role authenticated;set local request.jwt.claims='${claims}';select public.reserve_establish_staff_link('${target}','${staff}','${member_user}','${key}')`;
      const race = await compete(
        ...(creationFirst ? [establish, withdraw] : [withdraw, establish]),
      );
      // A rejected serializable withdrawal has not committed. Reissue it
      // before checking the durable effect of permanent withdrawal.
      if (creationFirst && race.retry) txn(withdraw);
      if (!creationFirst && !race.retry)
        assert.equal(JSON.parse(race.output).error, "link_conflict");
      const create = async () =>
        (
          await rpc(token, "establish_staff_link", {
            ...args,
            creation_key: key,
          })
        ).json();
      assert.equal((await create()).error, "link_conflict");
      assert.equal(
        sql(
          `select count(*) from reserve_internal.staff_user_links where tenant_id='${target}' and creation_key='${key}' and revoked_at is not null and revoked_by is null and withdrawal_source='${reason}'`,
        ),
        creationFirst ? "1" : "0",
      );
      assert.equal(
        sql(
          `select count(*) from reserve_internal.staff_user_links where tenant_id='${target}' and user_id='${member_user}' and revoked_at is null`,
        ),
        "0",
      );
      txn(`update ${table} set status='ACTIVE' where id='${id}'`);
      const old = await rpc(token, "set_staff_user_link", {
        ...args,
        revoke_link: false,
        expected_link: null,
      });
      assert.deepEqual(await old.json(), { error: "creation_key_required" });
      assert.equal((await create()).error, "link_conflict");
      assert.equal(
        (await (await rpc(token, "prepare_staff_link", decision)).json()).error,
        "link_conflict",
      );
      const privateRetry = sql(
        `begin;set local role authenticated;set local request.jwt.claims='${claims}';select reserve_internal.staff_link_record('${target}','${staff}','${member_user}','${key}',true);rollback`,
      );
      assert.deepEqual(JSON.parse(privateRetry), { error: "link_conflict" });
      assert.equal(
        (await (await rpc(own, "today_agenda", { target })).json()).error,
        "staff_link_required",
      );
      console.log(
        "PASS independent database writers",
        reason,
        creationFirst
          ? "creation committed first"
          : "withdrawal committed first",
        "serialization retry",
        race.retry,
      );
    }
  }
  for (const revokeFirst of [true, false]) {
    const key = randomUUID(),
      lookup = () =>
        rpc(token, "read_staff_verification", {
          ...args,
          decision_key: key,
        }).then((r) => r.json());
    assert.deepEqual(await lookup(), { creation_key: null });
    const current = await prepareDecision(token, args),
      unused = await prepareDecision(token, args, key);
    assert.deepEqual(await lookup(), { creation_key: unused.creation_key });
    const { link } = await (
      await rpc(token, "establish_staff_link", current)
    ).json();
    assert.ok(link);
    const session = `set local role authenticated;set local request.jwt.claims='${claims}';`;
    const revoke =
      session +
      `select reserve_internal.set_staff_user_link('${target}','${staff}','${member_user}',true,'${link}')`;
    const establish =
      session +
      `do $$ begin perform reserve_internal.staff_link_record('${target}','${staff}','${member_user}','${unused.creation_key}',true);end $$`;
    const race = await compete(
      ...(revokeFirst ? [revoke, establish] : [establish, revoke]),
    );
    if (!revokeFirst && race.retry)
      assert.equal(
        (
          await (
            await rpc(token, "set_staff_user_link", {
              ...args,
              revoke_link: true,
              expected_link: link,
            })
          ).json()
        ).revoked,
        true,
      );
    assert.deepEqual(
      await (await rpc(token, "establish_staff_link", unused)).json(),
      { error: "link_conflict" },
    );
    assert.equal(
      sql(
        `select count(*) from reserve_internal.staff_link_decisions where creation_key in ('${current.creation_key}','${unused.creation_key}') and withdrawn_at is not null`,
      ),
      "2",
    );
    assert.deepEqual(await lookup(), { creation_key: null });
    console.log(
      "PASS exact manager withdrawal vs unused decision, revocation first",
      revokeFirst,
    );
  }
  const decision = await prepareDecision(token, args);
  const grant = await (
    await rpc(token, "establish_staff_link", decision)
  ).json();
  assert.ok(grant.link);
  const subject = JSON.stringify(
    JSON.parse(Buffer.from(own.split(".")[1], "base64url")),
  ).replaceAll("'", "''");
  const reader = connection(),
    result = reader.lines[Symbol.asyncIterator]();
  const query = `select public.reserve_today_agenda('${target}') ? 'items';\n`;
  try {
    reader.child.stdin.write(
      `begin isolation level repeatable read read only;set local role authenticated;set local request.jwt.claims='${subject}';` +
        query,
    );
    assert.equal((await result.next()).value, "t");
    const withdrawal = await rpc(token, "set_staff_user_link", {
      ...args,
      revoke_link: true,
      expected_link: grant.link,
    });
    assert.deepEqual(await withdrawal.json(), {
      link: grant.link,
      revoked: true,
    });
    reader.child.stdin.write(query);
    assert.equal((await result.next()).value, "t");
    const fresh = await rpc(own, "today_agenda", { target });
    assert.deepEqual(await fresh.json(), { error: "staff_link_required" });
    console.log(
      "PASS established read snapshot, committed exact-ID withdrawal and denial in a fresh read transaction",
    );
  } finally {
    reader.child.stdin.end("rollback;\n");
    assert.equal(await reader.done, 0);
  }
}
