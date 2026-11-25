import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const stack = resolve(process.argv[2]);
const project = readFileSync(join(stack, "supabase/config.toml"), "utf8").match(
  /^project_id = "(.*)"$/m,
)?.[1];
assert.ok(["reserve_m32_local", "reserve_m61_local"].includes(project));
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
assert.deepEqual(versions(), base);
const file = "20261125063000_reserve_today_agenda.sql";
copyFileSync(
  join("integration/veni-publishing/supabase/migrations", file),
  join(stack, "supabase/migrations", file),
);
execFileSync(
  process.execPath,
  [
    "node_modules/supabase/dist/supabase.js",
    "migration",
    "up",
    "--local",
    "--workdir",
    stack,
  ],
  { stdio: "inherit" },
);
assert.deepEqual(versions(), [...base, file.split("_")[0]]);
