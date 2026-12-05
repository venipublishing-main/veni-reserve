// Materialize a new local ledger. Starting the services is a separate command.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { resolve, join } from "node:path";
import process from "node:process";
import console from "node:console";
import { stages } from "./stages.mjs";

const [website, arcana] = process.argv.slice(2);
assert.ok(website && arcana, "Pass the accepted Website and Arcana checkouts.");
const stack = resolve(".tmp/practice-stack");
assert.ok(
  !existsSync(stack),
  "Choose the existing prepared preview or start from a clean worktree.",
);
assert.equal(
  execFileSync("git", ["-C", arcana, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim(),
  "ae1c4929ce8d8aaa954eacfe9b4494bfb2924301",
);
execFileSync(
  process.execPath,
  [
    "local/practitioner-schedules/prepare.mjs",
    website,
    stack,
    "--complete",
    arcana,
  ],
  { stdio: "inherit" },
);
const dir = join(stack, "supabase/migrations");
assert.equal(readdirSync(dir).filter((f) => f.endsWith(".sql")).length, 30);
for (const name of stages)
  copyFileSync(
    join("integration/veni-publishing/supabase/migrations", name),
    join(dir, name),
  );
const path = join(stack, "supabase/config.toml");
const cfg = readFileSync(path, "utf8");
assert.match(cfg, /project_id = "reserve_m32_local"/);
writeFileSync(
  path,
  cfg
    .replace('"reserve_m32_local"', '"reserve_m623_local"')
    .replaceAll("5942", "5632"),
);
assert.equal(
  new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.split("_")[0]),
  ).size,
  55,
);
console.log("Prepared 55 ordered local migrations for reserve_m623_local.");
