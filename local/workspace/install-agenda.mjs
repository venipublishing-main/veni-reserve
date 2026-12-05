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
assert.ok(["reserve_m32_local", "reserve_m61_local", "reserve_m623_local", "reserve_m624_local", "reserve_m624_ops"].includes(project));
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
assert.deepEqual(versions(), [...previous, file.split("_")[0]]);
