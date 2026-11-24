import assert from "node:assert/strict";
import console from "node:console";
import { execFileSync } from "node:child_process";
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { sql } from "../practitioner-schedules/fixture.mjs";

export function relations() {
  return sql(
    "select quote_ident(schemaname)||'.'||quote_ident(tablename) from pg_tables where schemaname in ('reserve','reserve_internal','reserve_sample') or (schemaname='auth' and tablename='users') order by 1",
  )
    .split("\n")
    .map((t) => t.trim());
}
export function snapshot(tables) {
  return sql(
    tables
      .map(
        (t) =>
          `select '${t}',count(*),md5(coalesce(string_agg(to_jsonb(r)::text,chr(10) order by to_jsonb(r)::text),'')) from ${t} r`,
      )
      .join(" union all ") + " order by 1",
  );
}
export function upgrade() {
  const stack = process.argv[2],
    dir = "integration/veni-publishing/supabase/migrations";
  const tables = relations();
  assert.ok(tables.includes("reserve_sample.publication"));
  assert.equal(
    sql(
      "select exists(select from reserve_internal.booking_participants) and exists(select from reserve_sample.publication)",
    ),
    "t",
  );
  const before = snapshot(tables);
  const files = readdirSync(dir).filter((n) =>
    n.endsWith("_reserve_customer_booking_evidence.sql"),
  );
  assert.equal(files.length, 1);
  copyFileSync(
    join(dir, files[0]),
    join(stack, "supabase/migrations", files[0]),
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
  assert.equal(snapshot(tables), before);
  assert.equal(
    sql("select count(*) from reserve_internal.customer_profiles"),
    "0",
  );
  console.log(
    "M5.3 populated upgrade preserved all rows in",
    tables.length,
    "relations including publication and legacy customers",
  );
}
