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
const performance = process.argv.includes("--performance");
const qualification = performance || process.argv.includes("--qualification");
const stack = resolve(
  performance
    ? ".tmp/m625-preview"
    : qualification
      ? ".tmp/qualification-stack"
      : ".tmp/practice-stack",
);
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
const count = performance ? 29 : qualification ? 26 : 25;
for (const name of stages.slice(0, count))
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
    .replace(
      '"reserve_m32_local"',
      performance
        ? '"reserve_m625_preview"'
        : qualification
          ? '"reserve_m624_ops"'
          : '"reserve_m623_local"',
    )
    .replaceAll("5942", performance ? "5702" : qualification ? "5662" : "5632")
    .replaceAll(
      "59431",
      performance ? "57031" : qualification ? "56631" : "56331",
    )
    .replace(
      'site_url = "http://127.0.0.1:57031"',
      'site_url = "http://127.0.0.1:57032"',
    )
    .replace(
      'site_url = "http://127.0.0.1:56631"',
      'site_url = "http://127.0.0.1:56632"',
    ),
);
assert.equal(
  new Set(
    readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .map((f) => f.split("_")[0]),
  ).size,
  performance ? 59 : qualification ? 56 : 55,
);
console.log(
  "Prepared",
  performance ? 59 : qualification ? 56 : 55,
  "ordered local migrations.",
);
