import { stages } from "../stages.mjs";
import assert from "node:assert/strict";
import { copyFileSync, readFileSync, readdirSync } from "node:fs";
import process from "node:process";
import { join } from "node:path";
const [stack, total] = process.argv.slice(2);
assert.equal(stack, join(process.env.RUNNER_TEMP, "reserve-m32"));
assert.ok(["44", "56", "57", "59"].includes(total));
const dir = join(stack, "supabase/migrations");
const expected = readFileSync(join(stack, "expected-versions"), "utf8")
  .trim()
  .split(/\r?\n/);
assert.equal(expected.length, 30);
for (const name of stages.slice(0, Number(total) - 30)) {
  copyFileSync(
    join("integration/veni-publishing/supabase/migrations", name),
    join(dir, name),
  );
  expected.push(name.split("_")[0]);
}
assert.deepEqual(
  readdirSync(dir)
    .filter((n) => n.endsWith(".sql"))
    .sort()
    .map((n) => n.split("_")[0]),
  expected,
);
