import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { snapshot, relations } from "../published-catalogue/form-upgrade.mjs";

const dir = "integration/veni-publishing/supabase/migrations",
  file = readdirSync(dir).find((f) =>
    f.endsWith("_reserve_workspace_context.sql"),
  );
await test("populated M5 upgrade preserves every existing row", () => {
  const tables = relations(),
    before = snapshot(tables);
  assert.ok(tables.includes("reserve_internal.appointments"));
  copyFileSync(
    join(dir, file),
    join(process.argv[2], "supabase/migrations", file),
  );
  execFileSync(
    process.execPath,
    [
      "node_modules/supabase/dist/supabase.js",
      "migration",
      "up",
      "--local",
      "--workdir",
      process.argv[2],
    ],
    { stdio: "inherit" },
  );
  assert.deepEqual(relations(), tables);
  assert.equal(snapshot(tables), before);
});
