// Local-only. Reuse CI's independent pins and verify every input before Docker.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  readdirSync,
  copyFileSync,
  mkdtempSync,
  mkdirSync,
} from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
const [website = ".tmp/website", arcana = ".tmp/arcana", mode] =
  process.argv.slice(2);
assert.ok([undefined, "--prepare-only", "--ci"].includes(mode));
const text = (cmd, ...args) =>
  execFileSync(cmd, args, { encoding: "utf8" }).trim();
assert.equal(
  text("git", "-C", arcana, "rev-parse", "HEAD"),
  "ae1c4929ce8d8aaa954eacfe9b4494bfb2924301",
);
assert.equal(
  text("git", "-C", website, "rev-parse", "HEAD"),
  "6678951395e3fec86b5eaf8103df342cbd1ee57d",
);
for (const dir of [website, arcana])
  assert.equal(
    text("git", "-C", dir, "status", "--porcelain", "--untracked-files=no"),
    "",
  );
if (mode === "--ci") assert.equal(process.env.GITHUB_ACTIONS, "true");
else {
  mkdirSync(".tmp", { recursive: true });
  process.env.RUNNER_TEMP = mkdtempSync(resolve(".tmp/preview-"));
}
const stack = join(process.env.RUNNER_TEMP, "reserve-m32");
const run = (...args) =>
  execFileSync(process.execPath, args, { stdio: "inherit" });
run(
  "local/practitioner-schedules/prepare.mjs",
  website,
  stack,
  "--complete",
  arcana,
);
for (const stage of ["44", "59"])
  run("local/workspace/qualification/stage.mjs", stack, stage);
const ledger = join(stack, "supabase/migrations");
const { sequence } = JSON.parse(
  readFileSync("docs/engineering/m6-27/sequence.json", "utf8"),
);
const candidate = "20261211102752_reserve_staff_dispatch.sql";
// The first 59 hashes retain the accepted sequence. The unadopted v60
// candidate is reviewed separately from the accepted historical #84 artifact.
const revision = JSON.parse(
  readFileSync("docs/engineering/m6-28/candidate.json", "utf8"),
);
assert.equal(sequence[59].sha256LF, revision.predecessor);
sequence[59].sha256LF = revision.candidate;
copyFileSync(
  join("integration/veni-publishing/supabase/migrations", candidate),
  join(ledger, candidate),
);
assert.equal(sequence.length, 60);
assert.deepEqual(
  readdirSync(ledger)
    .filter((n) => n.endsWith(".sql"))
    .sort(),
  sequence.map((s) => s.source),
);
for (const { source, sha256LF } of sequence)
  assert.equal(
    createHash("sha256")
      .update(
        readFileSync(join(ledger, source), "utf8").replaceAll("\r\n", "\n"),
      )
      .digest("hex"),
    sha256LF,
    source,
  );
console.log(
  "Verified 60 ordered rehearsal sources including the synthetic foundation",
);
if (!mode) {
  assert.ok(
    !existsSync(".dev.vars"),
    "Use a disposable checkout without environment bindings",
  );
  assert.equal(
    text("docker", "ps", "-aq", "--filter", "name=reserve_m32_local"),
    "",
    "Existing local stack in use",
  );
  assert.equal(
    text("docker", "volume", "ls", "-q", "--filter", "name=reserve_m32_local"),
    "",
    "Existing local volumes in use",
  );
  process.env.RESERVE_ACCOUNT_CHECKOUT = resolve(website);
  process.env.SUPABASE_EXPERIMENTAL_STACK = "0";
  const cli = "node_modules/supabase/dist/supabase.js";
  execFileSync(
    process.execPath,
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
  try {
    run(
      "local/workspace/practice-browser.mjs",
      stack,
      "--installation",
      "--preview",
      "--five",
    );
  } finally {
    run(cli, "stop", "--workdir", stack, "--no-backup");
  }
}
