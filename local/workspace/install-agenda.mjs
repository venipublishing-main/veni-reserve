import {URL} from 'node:url';
import {stages} from "./stages.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const stack = resolve(process.argv[2]);
const project = readFileSync(join(stack, "supabase/config.toml"), "utf8").match(
  /^project_id = "(.*)"$/m,
)?.[1];
assert.ok(["reserve_m32_local", "reserve_m61_local", "reserve_m623_local", "reserve_m624_local", "reserve_m624_ops","reserve_m625_ops","reserve_m625_upgrade"].includes(project));
const versions = () =>
  execFileSync(
    "docker",
    [
      "exec",
      "supabase_db_" + project,
      "psql",
      "-XAtq",
      "-U",
      "postgres",
      "-c",
      "select version from supabase_migrations.schema_migrations order by version",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
const base = readFileSync(join(stack, "expected-versions"), "utf8")
  .trim()
  .split(/\r?\n/);
assert.equal(base.length, 30);
assert.equal(base.at(-1), "20261125035248");

const stage = process.argv[3] ?? stages[0];
const index = stages.indexOf(stage);
assert.ok(index >= 0, "Unknown workspace migration");
const previous = [
  ...base,
  ...stages.slice(0, index).map((f) => f.split("_")[0]),
];
assert.deepEqual(versions(), previous);
const file = stages[index];
copyFileSync(
  join("integration/veni-publishing/supabase/migrations", file),
  join(stack, "supabase/migrations", file),
);
const cli = "node_modules/supabase/dist/supabase.js";
const args = [cli,"migration","up","--local","--workdir",stack];
const childEnv = {...process.env};
if (process.env.RESERVE_TEST_WINDOWS_LOOPBACK === 'secondary') {
  assert.equal(process.platform,'win32');
  assert.equal(project,'reserve_m625_upgrade');
  const state = JSON.parse(execFileSync(process.execPath,[cli,'status','--workdir',stack,'-o','json'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}));
  const url = new URL(state.DB_URL);
  assert.equal(url.hostname,'127.0.0.1');assert.equal(url.port,'57122');
  childEnv.PGPASSWORD = decodeURIComponent(url.password);
  url.password='';url.hostname='127.0.0.2';url.searchParams.set('sslmode','disable');
  args.splice(3,1,'--db-url',url.href);
}
execFileSync(process.execPath,args,{env:childEnv,stdio:'inherit'});
assert.deepEqual(versions(), [...previous, file.split("_")[0]]);
