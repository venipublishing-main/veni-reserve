import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import process from "node:process";
import pg from "pg";

const actions = new Set(["verify", "reject", "approve", "decline", "consume", "suspend", "resume", "revoke"]);
const identifier = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The custodian configures one private database endpoint and its CA on the
// officer's machine. node-postgres obtains that person's password from pgpass.
export function officerConnection({ host, port, user, ca }) {
  if (!/^[a-z0-9][a-z0-9.-]*$/i.test(host ?? "") ||
      !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^[a-z][a-z0-9_]{1,62}$/.test(user ?? "") ||
      !ca?.includes("BEGIN CERTIFICATE")) throw Error("Invalid private endpoint configuration");
  return {
    host, port, database: "postgres", user,
    ssl: { ca, rejectUnauthorized: true, servername: host },
    application_name: "reserve-officer", connectionTimeoutMillis: 5000,
    statement_timeout: 8000, lock_timeout: 2000,
  };
}

// The same evidence file identifies an uncertain decision after reauthentication.
export function evidenceRecord(bytes) {
  const evidence = JSON.parse(bytes.toString("utf8"));
  if (!identifier.test(evidence.reference) || !identifier.test(evidence.application) ||
      !actions.has(evidence.action) || typeof evidence.reason !== "string" ||
      !evidence.reason.trim()) throw Error("Evidence requires a reference, application, action and reason");
  return { ...evidence, digest: createHash("sha256").update(bytes).digest("hex") };
}

export async function officerOperation(client, evidence) {
  if (!evidence) return (await client.query("select * from reserve_internal.workspace_review_queue()")).rows;
  const { rows } = await client.query(
    "select reserve_internal.workspace_review($1,$2,$3,$4) receipt",
    [evidence.application, evidence.action, evidence.reference, evidence.digest],
  );
  return rows[0].receipt;
}

async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const ca = await readFile(config.caFile, "utf8");
  const client = new pg.Client(officerConnection({ ...config, ca }));
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    await client.connect();
    const role = (await client.query(
      "select session_user as login, rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication as privileged from pg_roles where rolname=session_user",
    )).rows[0];
    if (!role || role.login !== config.user || role.privileged) throw Error("Use an appointed personal login");
    const rows = await officerOperation(client);
    for (const row of rows) process.stdout.write(JSON.stringify(row.organisation) + "  " + row.application + "  " + row.last_action + "\n");
    const file = await prompt.question("Evidence file for a decision or receipt recovery (Enter to exit): ");
    if (!file) return;
    const evidence = evidenceRecord(await readFile(file));
    const confirm = await prompt.question("Confirm " + evidence.action + " for " + evidence.application + " with evidence " + evidence.reference + " [yes/no]: ");
    if (confirm.trim() === "yes") process.stdout.write("Receipt " + await officerOperation(client, evidence) + "\n");
  } finally {
    prompt.close();
    await client.end();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    // Driver errors may contain endpoint, applicant or authentication details.
    const code = /^[A-Z0-9]{5}$/.test(error.code) ? " (" + error.code + ")" : "";
    process.stderr.write("Decision unconfirmed" + code + ". Check your appointment and reconnect with the original evidence file.\n");
    process.exitCode = 1;
  });
}
