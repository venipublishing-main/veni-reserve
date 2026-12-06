import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import process from "node:process";
import console from "node:console";
const [, , website, arcana] = process.argv;
assert.ok(
  website && arcana,
  "Supply the pinned Website and Arcana checkout paths.",
);
const performance = process.argv.includes("--performance");
const project = performance ? "reserve_m625_preview" : "reserve_m624_ops";
const stack = performance ? ".tmp/m625-preview" : ".tmp/qualification-stack",
  node = process.execPath;
if (!existsSync(stack))
  execFileSync(
    node,
    [
      "local/workspace/prepare-practice.mjs",
      website,
      arcana,
      performance ? "--performance" : "--qualification",
    ],
    { stdio: "inherit" },
  );
const cfg = readFileSync(stack + "/supabase/config.toml", "utf8");
assert.equal(cfg.match(/^project_id = "(.*)"$/m)?.[1], project);
if (!performance)
  assert.ok(cfg.includes('site_url = "http://127.0.0.1:56632"'));
else assert.match(cfg, /^site_url = "http:\/\/127\.0\.0\.1:57032"$/m);
const cli = "node_modules/supabase/dist/supabase.js";
execFileSync(
  node,
  [
    cli,
    "start",
    "--workdir",
    stack,
    "-x",
    "realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor",
  ],
  { stdio: ["ignore", "ignore", "inherit"] },
);
const ledger = execFileSync(
  "docker",
  [
    "exec",
    "supabase_db_" + project,
    "psql",
    "-U",
    "postgres",
    "-Atc",
    "select count(*)||'|'||max(version) from supabase_migrations.schema_migrations",
  ],
  { encoding: "utf8" },
).trim();
assert.equal(
  ledger,
  performance ? "59|20261206041730" : "56|20261205122542",
  "Verify the disposable preview ledger.",
);
execFileSync(node, ["local/workspace/operational-authority.mjs", stack], {
  stdio: "inherit",
});
console.log(
  "Opening the synthetic manager and reception workspaces. Close the preview when finished.",
);
execFileSync(
  node,
  ["local/workspace/practice-browser.mjs", stack, "--preview"],
  {
    stdio: "inherit",
    env: { ...process.env, RESERVE_ACCOUNT_CHECKOUT: resolve(website) },
  },
);
