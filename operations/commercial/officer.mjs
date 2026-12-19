import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { pathToFileURL } from "node:url";
import process from "node:process";
import pg from "pg";
import { Buffer } from "node:buffer";

const actions = new Set([
  "verify",
  "reject",
  "approve",
  "decline",
  "consume",
  "suspend",
  "resume",
  "revoke",
]);
const identifier =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The custodian configures one private database endpoint and its CA on the
// officer's machine. node-postgres obtains that person's password from pgpass.
export function officerConnection({ host, port, user, ca }) {
  if (
    !/^[a-z0-9][a-z0-9.-]*$/i.test(host ?? "") ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^[a-z][a-z0-9_]{1,62}$/.test(user ?? "") ||
    typeof ca !== "string" ||
    !ca.includes("BEGIN CERTIFICATE")
  )
    throw Error("Invalid private endpoint configuration");
  return {
    host,
    port,
    database: "postgres",
    user,
    ssl: { ca, rejectUnauthorized: true, servername: host },
    application_name: "reserve-officer",
    connectionTimeoutMillis: 5000,
    statement_timeout: 8000,
    lock_timeout: 2000,
  };
}

// The same evidence file identifies an uncertain decision after reauthentication.
export function evidenceRecord(bytes) {
  const evidence = JSON.parse(bytes.toString("utf8"));
  if (
    !identifier.test(evidence.reference) ||
    !identifier.test(evidence.application) ||
    !actions.has(evidence.action) ||
    typeof evidence.reason !== "string" ||
    !evidence.reason.trim()
  )
    throw Error(
      "Evidence requires a reference, application, action and reason",
    );
  return {
    ...evidence,
    digest: createHash("sha256").update(bytes).digest("hex"),
  };
}

export async function officerOperation(client, evidence) {
  if (!evidence)
    return (
      await client.query(
        "select * from reserve_internal.workspace_review_queue()",
      )
    ).rows;
  const lifecycle=["suspend","resume","revoke"].includes(evidence.action);
  if(lifecycle && ("grant" in evidence || "revision" in evidence) &&
    (!identifier.test(evidence.grant)|| !Number.isInteger(evidence.revision)||evidence.revision<0))
    throw Error("Incomplete grant selection");
  // Unbound historical files can only retrieve a matching receipt in SQL.
  if(!lifecycle && evidence.grant) throw Error("Wrong queue");
  const decision=[evidence.action,evidence.reference,evidence.digest];
  const {rows}=evidence.grant
    ? await client.query("select reserve_internal.manage_workspace($1,$2,$3,$4,$5,$6) receipt",
       [evidence.application,evidence.grant,evidence.revision,...decision])
    : await client.query("select reserve_internal.workspace_review($1,$2,$3,$4) receipt",
       [evidence.application,...decision]);
  const receipt = rows[0]?.receipt;
  if (typeof receipt !== "string" || !identifier.test(receipt))
    throw Error("Missing officer receipt");
  return receipt;
}

async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, "utf8"));
  const ca = await readFile(config.caFile, "utf8");
  const client = new pg.Client(officerConnection({ ...config, ca }));
  const prompt = createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    await client.connect();
    const role = (
      await client.query(
        "select session_user as login, rolsuper or rolcreaterole or rolcreatedb or rolbypassrls or rolreplication as privileged from pg_roles where rolname=session_user",
      )
    ).rows[0];
    if (!role || role.login !== config.user || role.privileged)
      throw Error("Use an appointed personal login");
    const rows = (await officerOperation(client)).filter(row=>["apply","resubmit","verify","approve"].includes(row.last_action));
    for (const [index, row] of rows.entries()) {
      process.stdout.write(
        index +
          1 +
          ". " +
          JSON.stringify(row.organisation) +
          "  " +
          row.last_action +
          "  Applicant " +
          row.applicant +
          "  Business " +
          row.application +
          "\n",
      );
    }
    const choice = (
      await prompt.question(
        "Application number, M to manage a grant, R to recover a previous decision, or Enter to exit: ",
      )
    ).trim();
    if (!choice) return;
    let evidence;
    if (choice.toLowerCase() === "r") {
      const path = await prompt.question("Saved decision file: ");
      evidence = evidenceRecord(await readFile(path));
    } else {
      const managing=choice.toLowerCase()==="m";
      let selected=rows[Number(choice)-1];
      if(managing){
        const grants=(await client.query("select * from reserve_internal.workspace_management_queue()")).rows;
        grants.forEach((g,i)=>process.stdout.write((i+1)+". "+JSON.stringify(g.organisation)+"  "+g.state+"  Business "+g.application+"  Grant "+g.grant_id+"\n"));
        const number=await prompt.question("Grant number: ");
        selected=grants[Number(number)-1];
      }
      if (!selected) throw Error("Unknown application");
      const action = (
        await prompt.question(
          managing ? "Manage (suspend, resume, revoke): " : "Decision (verify, reject, approve, decline, consume): ",
        )
      ).trim();
      if (managing !== ["suspend","resume","revoke"].includes(action)) throw Error("Wrong queue");
      const reason = (
        await prompt.question("Reason or independent case reference: ")
      ).trim();
      const source = await prompt.question(
        "Path to the independent supporting evidence: ",
      );
      const sourceDigest = createHash("sha256")
        .update(await readFile(source))
        .digest("hex");
      const reference = randomUUID();
      const file = join(config.receiptsDir, reference + ".json");
      const bytes = Buffer.from(
        JSON.stringify({
          reference,
          application: selected.application,
          ...(managing ? {grant:selected.grant_id,revision:selected.revision}:{}),
          action,
          reason,
          sourceDigest,
        }),
      );
      evidence = evidenceRecord(bytes);
      await writeFile(file, bytes, { flag: "wx", mode: 0o600, flush: true });
      process.stdout.write(
        "Keep this decision file for recovery: " + file + "\n",
      );
    }
    const confirm = await prompt.question(
      "Confirm " +
        evidence.action +
        " for " +
        evidence.application +
        (evidence.grant?" grant "+evidence.grant+" revision "+evidence.revision:
          ["suspend","resume","revoke"].includes(evidence.action)?" (legacy receipt lookup only)":"") +
        " with evidence " +
        evidence.reference +
        " [yes/no]: ",
    );
    if (confirm.trim() === "yes")
      process.stdout.write(
        "Decision " +
          evidence.reference +
          " confirmed. Receipt " +
          (await officerOperation(client, evidence)) +
          "\n",
      );
  } finally {
    prompt.close();
    await client.end();
  }
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv[2]).catch((error) => {
    // Driver errors may contain endpoint, applicant or authentication details.
    const code = /^[A-Z0-9]{5}$/.test(error.code)
      ? " (" + error.code + ")"
      : "";
    if(error.message==="fresh_grant_selection_required")
      process.stderr.write("No matching historical decision. Choose M and review the current grant before a new decision.\n");
    process.stderr.write(
      "Decision unconfirmed" +
        code +
        ". Check your appointment and reconnect with the original evidence file.\n",
    );
    process.exitCode = 1;
  });
}
