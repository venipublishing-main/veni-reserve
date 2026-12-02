import assert from "node:assert/strict";
import pg from "pg";
import { setTimeout as delay } from "node:timers/promises";

// The writer's uncommitted withdrawal holds the same tenant fence as creation.
// Observe an actual blocked backend before allowing the withdrawal to commit.
export async function withdrawDuringCommit({ target, commit, sql }) {
  const writer = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    database: "postgres",
    user: "postgres",
    password: "postgres",
  });
  await writer.connect();
  let pending;
  try {
    await writer.query("begin isolation level serializable");
    await writer.query(
      "delete from reserve_internal.assisted_capture_policy where tenant_id=$1 and channel='telephone'",
      [target],
    );
    const {
      rows: [{ pid }],
    } = await writer.query("select pg_backend_pid() pid");
    pending = commit();
    const waitUntil = Date.now() + 15000;
    while (
      sql(
        `select exists(select from pg_stat_activity where ${Number(pid)}=any(pg_blocking_pids(pid)))`,
      ) !== "t"
    ) {
      assert.ok(
        Date.now() < waitUntil,
        "The commit never waited on the publication fence",
      );
      await delay(20);
    }
    await writer.query("commit");
    const result = await pending;
    assert.equal(result.ok, false);
    assert.ok(
      ["offer_changed", "evidence_required"].includes(result.v.message),
      JSON.stringify(result.v),
    );
  } finally {
    await writer.query("rollback");
    await writer.end();
    await pending;
  }
}
