// Reuse the accepted M6.28 stack and all eight checksummed Commercial sources.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join, basename } from "node:path";
import process from "node:process";
const ordering = process.argv.includes("--agenda-order");
const colours = ordering || process.argv.includes("--practitioner-colours");
if (colours) assert.ok(process.argv.includes("--release-candidate"));
const [stack, repo] = process.argv.slice(2);
const migrations = join(stack, "supabase/migrations");
assert.match(
  readFileSync(join(stack, "supabase/config.toml"), "utf8"),
  /^project_id = "reserve_(m32_local|m629_local)"$/m,
);
const plan = JSON.parse(
  readFileSync("docs/engineering/m6-24/adoption-manifest.json", "utf8"),
);
assert.equal(plan.commercial.length, 8);
const candidate = "20261212105105_reserve_commercial_pilot.sql";
function stage(file, data) {
  const path = join(migrations, file);
  if (readdirSync(migrations).includes(file))
    assert.equal(readFileSync(path, "utf8"), data);
  else writeFileSync(path, data, { flag: "wx" });
}
for (const [i, row] of plan.commercial.entries()) {
  const data = execFileSync(
    "git",
    [
      "-C",
      repo,
      "show",
      (process.argv.includes("--release-candidate") ? "6c90adc88537e7a93ea7a4ed787f272e1ca34604" : "13e5a90790a6997bb33ba5e95ac99b63d2582876") + ":" + row.file,
    ],
    { encoding: "utf8" },
  ).replaceAll("\r\n", "\n");
  assert.equal(
    createHash("sha256").update(data).digest("hex"),
    row.sqlLFsha256,
    row.file,
  );
  stage(String(20261211110001 + i) + "_" + basename(row.file).slice(15), data);
}
stage(
  candidate,
  readFileSync(
    "integration/veni-publishing/supabase/migrations/" + candidate,
    "utf8",
  ).replaceAll("\r\n", "\n"),
);
assert.equal(
  readdirSync(migrations).filter((f) => f.endsWith(".sql")).length,
  69,
);

if (process.argv.includes("--release-candidate")) {
  const release = "20261214034222_reserve_release_boundary.sql";
  stage(release, readFileSync(join("integration/veni-publishing/supabase/migrations",release),"utf8").replaceAll("\r\n","\n"));
  assert.equal(readdirSync(migrations).filter(f => f.endsWith(".sql")).length,70);
  const recurring = "20261217060200_reserve_recurring_appointments.sql";
  stage(recurring, readFileSync(join("integration/veni-publishing/supabase/migrations",recurring),"utf8").replaceAll("\r\n","\n"));
  assert.equal(readdirSync(migrations).filter(f => f.endsWith(".sql")).length,71);
  if (colours) {
    const file = "20261224090000_reserve_practitioner_colours.sql";
    stage(file, readFileSync(join("integration/veni-publishing/supabase/migrations",file),"utf8").replaceAll("\r\n","\n"));
    assert.equal(readdirSync(migrations).filter(f => f.endsWith(".sql")).length,72);
    if (ordering) {
      const file = "20261226123000_reserve_agenda_order.sql";
      stage(file, readFileSync(join("integration/veni-publishing/supabase/migrations",file),"utf8").replaceAll("\r\n","\n"));
      assert.equal(readdirSync(migrations).filter(f=>f.endsWith(".sql")).length,73);
    }
  }
}
