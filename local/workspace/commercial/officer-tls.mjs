import assert from "node:assert/strict";
import process from "node:process";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { URL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  rmdirSync,
  writeFileSync,
} from "node:fs";
import { rootCertificates } from "node:tls";
import { officerConnection } from "../../../operations/commercial/officer.mjs";

export async function namedOfficers(origin, connections) {
  const container = {
    "http://127.0.0.1:59421": "supabase_db_reserve_m32_local",
    "http://127.0.0.1:62921": "supabase_db_reserve_m629_local",
  }[origin];
  assert.ok(container, "Disposable project required");
  const exec = (user, args) =>
    execFileSync("docker", ["exec", "-u", user, container, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const temp = mkdtempSync(join(tmpdir(), "reserve-officer-"));
  const key = join(temp, "server.key"),
    cert = join(temp, "server.crt");
  try {
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    for (const [from, to] of [
      [key, "/tmp/m630.key"],
      [cert, "/tmp/m630.crt"],
    ]) {
      execFileSync(
        "docker",
        [
          "exec",
          "-i",
          "-u",
          "postgres",
          container,
          "sh",
          "-ec",
          'umask 077; cat > "$1"',
          "sh",
          to,
        ],
        { input: readFileSync(from), stdio: ["pipe", "ignore", "pipe"] },
      );
    }
  } finally {
    for (const file of [key, cert]) rmSync(file, { force: true });
    rmdirSync(temp);
  }
  const ca = exec("postgres", ["cat", "/tmp/m630.crt"]);
  writeFileSync(".tmp/m630-officer-ca.pem", ca);
  for (const command of [
    "alter system set ssl_cert_file='/tmp/m630.crt'",
    "alter system set ssl_key_file='/tmp/m630.key'",
    "alter system set ssl='on'",
    "select pg_reload_conf()",
  ])
    exec("postgres", [
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-c",
      command,
    ]);
  for (let n = 0; n < 20; n++) {
    if (
      exec("postgres", [
        "psql",
        "-XqAt",
        "-U",
        "supabase_admin",
        "-d",
        "postgres",
        "-c",
        "show ssl",
      ]).trim() === "on"
    )
      break;
    await delay(100);
  }
  const sessions = {};
  try {
    for (const [duty, dsn] of Object.entries(connections)) {
      const url = new URL(dsn);
      const config = {
        ...officerConnection({
          host: "localhost",
          port: Number(url.port),
          user: url.username,
          ca,
        }),
        password: url.password,
      };
      const client = new pg.Client(config);
      await client.connect();
      sessions[duty] = client;
      const {
        rows: [identity],
      } = await client.query(`select session_user as actor,
        (select ssl from pg_stat_ssl where pid=pg_backend_pid()) tls,
        has_table_privilege(session_user,'reserve_internal.workspace_reviewers','update') can_appoint,
        has_schema_privilege(session_user,'veni_entitlement','usage') commercial_sql,
        (select rolsuper or rolbypassrls or rolcreaterole from pg_roles where rolname=session_user) unrestricted`);
      assert.deepEqual(identity, {
        actor: url.username,
        tls: true,
        can_appoint: false,
        commercial_sql: false,
        unrestricted: false,
      });
      await assert.rejects(
        client.query("select * from reserve_internal.workspace_events"),
        { code: "42501" },
      );
      const wrongServer = new pg.Client({
        ...config,
        ssl: { ...config.ssl, ca: rootCertificates },
      });
      await assert.rejects(wrongServer.connect());
      await wrongServer.end();
    }
    return sessions;
  } catch (error) {
    await Promise.all(Object.values(sessions).map((c) => c.end()));
    throw error;
  }
}

// Drive the production console through its prompts, on a fresh personal TLS
// connection. Only the synthetic login is passed to the child process.
export async function manageConsole(dsn, application, grant, action) {
  return recoverConsole(dsn, { application,grant,action }, true);
}
export async function recoverConsole(dsn, attestation, managing=false) {
  const url = new URL(dsn);
  const dir = mkdtempSync(join(tmpdir(), "m630-recovery-"));
  const profile = join(dir, "profile.json");
  const file = join(dir, "decision.json");
  try {
    writeFileSync(
      profile,
      JSON.stringify({
        host: "localhost",
        port: Number(url.port),
        user: url.username,
        caFile: ".tmp/m630-officer-ca.pem",
        receiptsDir: dir,
      }),
    );
    writeFileSync(file, JSON.stringify(attestation), { mode: 0o600 });
    async function drive(prompts) {
      const child = spawn(process.execPath,["operations/commercial/officer.mjs",profile], {
        env: { ...process.env, PGPASSWORD: url.password }, timeout:15000, windowsHide:true
      });
      let output="";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", text=>{
        output+=text;
        if(prompts.length && output.endsWith(prompts[0][0])){
          const answer=prompts.shift()[1];
          child.stdin.write((typeof answer==="function"?answer(output):answer)+"\n");
        }
      });
      const code=await new Promise((resolve,reject)=>{
        child.once("error",reject);
        child.once("close",resolve);
      });
      assert.equal(code,0,"Officer console failed");
      return output;
    }
    let saved=file;
    if(managing){
      const output=await drive([
        ["Enter to exit: ","M"],
        ["Grant number: ",text=>{
          const row=text.split("\n").find(line=>line.includes("Business "+attestation.application+"  Grant "+attestation.grant));
          return row?.match(/(\d+)\. "/)?.[1] ?? "0";
        }],
        ["resume, revoke): ",attestation.action],
        ["case reference: ","Synthetic lifecycle management"],
        ["supporting evidence: ",file],["[yes/no]: ","yes"]
      ]);
      saved=output.match(/Keep this decision file for recovery: ([^\r\n]+)/)?.[1];
      assert.ok(saved && saved.startsWith(dir));
      attestation=JSON.parse(readFileSync(saved,"utf8"));
    }
    try {
      const output=await drive([["Enter to exit: ","R"],["Saved decision file: ",saved],["[yes/no]: ","yes"]]);
      assert.ok(output.includes("Decision "+attestation.reference+" confirmed. Receipt "+(attestation.grant??attestation.reference)));
    } finally {
      if(managing) rmSync(saved,{force:true});
    }
    return attestation;
  } finally {
    for (const path of [profile, file]) rmSync(path, { force: true });
    rmdirSync(dir);
  }
}
