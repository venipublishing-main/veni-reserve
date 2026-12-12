import assert from "node:assert/strict";
import pg from "pg";
import { URL, pathToFileURL } from "node:url";
import process from "node:process";
import console from "node:console";

// Private candidate console. Each connection authenticates as one appointed
// officer. The applicant never receives these credentials or this endpoint.
export async function review(
  connection,
  action,
  tenant,
  originalKey,
  proof,
  beforeCommit,
) {
  const endpoint = new URL(connection);
  assert.ok(
    endpoint.protocol === "postgresql:" &&
      endpoint.hostname === "127.0.0.1" &&
      ["59422", "62922"].includes(endpoint.port) &&
      endpoint.pathname === "/postgres",
  );
  const client = new pg.Client({
    connectionString: connection,
    connectionTimeoutMillis: 5000,
  });
  await client.connect();
  try {
    if (action === "list")
      return (
        await client.query(
          "select * from reserve_internal.workspace_review_queue()",
        )
      ).rows;
    await client.query("begin");
    const r = await client.query(
      "select reserve_internal.workspace_review($1,$2,$3,$4) receipt",
      [tenant, action, originalKey, proof],
    );
    if (beforeCommit) await beforeCommit();
    await client.query("commit");
    return r.rows[0].receipt;
  } finally {
    await client.end();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const [action, tenant, key, proof] = process.argv.slice(2);
  console.log(
    await review(
      process.env.RESERVE_REVIEW_CONNECTION,
      action,
      tenant,
      key,
      proof,
    ),
  );
}
