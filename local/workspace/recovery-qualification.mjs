// Disposable qualification only. The archive stays inside the guarded local database container.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import console from "node:console";
import { performance } from "node:perf_hooks";
import pg from "pg";
import { URL, pathToFileURL } from "node:url";

export async function restorePractice(verifyReceipt) {
  const stack = process.argv[2],
    project = "reserve_m624_ops",
    container = "supabase_db_" + project;
  assert.match(
    readFileSync(join(stack, "supabase/config.toml"), "utf8"),
    /^project_id = "reserve_m624_ops"$/m,
  );
  const status = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "node_modules/supabase/dist/supabase.js",
        "status",
        "--workdir",
        stack,
        "-o",
        "json",
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  const url = new URL(status.DB_URL);
  assert.equal(url.origin, "null");
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.port, "56622");
  const tag = randomBytes(6).toString("hex"),
    dest = "recovery_" + tag,
    archive = "/tmp/" + dest + ".dump";
  const run = (...args) =>
    execFileSync("docker", ["exec", container, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const source = new pg.Client({ connectionString: status.DB_URL });
  const restoredUrl = new URL(url);
  restoredUrl.pathname = "/" + dest;
  const restored = new pg.Client({ connectionString: restoredUrl.toString() });
  const quote = (s) => '"' + s.replaceAll('"', '""') + '"';
  const schemas = [
    "auth",
    "public",
    "reserve",
    "reserve_internal",
    "supabase_migrations",
  ];
  async function fingerprint(db) {
    const tables = (
      await db.query(
        "select schemaname,tablename from pg_tables where schemaname=any($1) order by 1,2",
        [schemas],
      )
    ).rows;
    const results = [];
    for (const { schemaname, tablename } of tables) {
      const tab = quote(schemaname) + "." + quote(tablename);
      results.push([
        tab,
        (
          await db.query(
            "select count(*) n,md5(coalesce(string_agg(md5(to_jsonb(r)::text),'' order by md5(to_jsonb(r)::text)),'')) h from " +
              tab +
              " r",
          )
        ).rows[0],
      ]);
    }
    const policies = (
      await db.query(
        "select schemaname,tablename,policyname,roles,cmd,qual,with_check from pg_policies where schemaname=any($1) order by 1,2,3",
        [schemas],
      )
    ).rows;
    const routines = (
      await db.query(
        "select n.nspname,p.proname,pg_get_function_identity_arguments(p.oid) args,pg_get_userbyid(p.proowner) owner,p.prosecdef,(select jsonb_agg(to_jsonb(x) order by x.grantee,x.grantor,x.privilege_type) from aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) x) acl,md5(p.prosrc) body from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname=any($1) order by 1,2,3",
        [schemas],
      )
    ).rows;
    return { results, policies, routines };
  }
  let created = false;
  try {
    await source.connect();
    await source.query("begin isolation level repeatable read read only");
    const snapshot = (await source.query("select pg_export_snapshot() id"))
      .rows[0].id;
    const input = await fingerprint(source);
    assert.ok(
      input.results.some(
        ([name, row]) =>
          name === '"reserve_internal"."appointments"' && Number(row.n) > 0,
      ),
    );
    const begin = performance.now();
    run(
      "pg_dump",
      "-U",
      "supabase_admin",
      "-Fc",
      "--snapshot",
      snapshot,
      "-d",
      "postgres",
      "-f",
      archive,
    );
    const dump = performance.now() - begin;
    await source.query("commit");
    const start = performance.now();
    run("createdb", "-U", "supabase_admin", "-T", "template0", dest);
    created = true;
    run(
      "pg_restore",
      "-U",
      "supabase_admin",
      "--exit-on-error",
      "-d",
      dest,
      archive,
    );
    await restored.connect();
    assert.deepEqual(await fingerprint(restored), input);
    if (verifyReceipt) await verifyReceipt(restored);
    console.log(
      JSON.stringify({
        recordSets: input.results.length,
        policies: input.policies.length,
        routines: input.routines.length,
        dumpMs: Math.round(dump),
        restoreAndVerifyMs: Math.round(performance.now() - start),
        snapshotMismatch: 0,
        authenticatedReceiptVerified: Boolean(verifyReceipt),
        scope: "same local cluster, existing roles and keys",
      }),
    );
  } finally {
    await restored.end().catch(() => {});
    await source.end().catch(() => {});
    if (created) run("dropdb", "-U", "supabase_admin", dest);
    run("rm", "-f", archive);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await restorePractice();
