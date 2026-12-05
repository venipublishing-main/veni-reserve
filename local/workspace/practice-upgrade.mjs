// Run after the v54 populated guest/reception regression lane.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { sql } from "../practitioner-schedules/fixture.mjs";
const versions = () =>
  sql(
    "select string_agg(version,',' order by version) from supabase_migrations.schema_migrations",
  ).split(",");
const before = versions();
assert.equal(before.length, 54);
const relations = sql(
  "select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('reserve','reserve_internal') order by 1",
).split("\n");
const columns = JSON.parse(
  sql(
    "select jsonb_object_agg(rel,cols) from (select format('%I.%I',table_schema,table_name) rel,string_agg(quote_ident(column_name),',' order by ordinal_position) cols from information_schema.columns where table_schema in ('reserve','reserve_internal') group by 1) q",
  ),
);
const summary = () =>
  sql(
    relations
      .map(
        (rel) =>
          "select '" +
          rel +
          "',count(*),md5(coalesce(string_agg(md5(to_jsonb(r)::text),',' order by md5(to_jsonb(r)::text)),'')) from (select " +
          columns[rel] +
          " from " +
          rel +
          ") r",
      )
      .join(" union all ") + " order by 1",
  );
const functions = () =>
  sql(
    "select jsonb_object_agg(p.oid::regprocedure::text,jsonb_build_array(pg_get_userbyid(proowner),proacl::text,prosecdef)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('reserve','reserve_internal') or (n.nspname='public' and p.proname like 'reserve_%')",
  );
const data = summary(),
  original = JSON.parse(functions());
assert.ok(
  Number(sql("select count(*) from reserve_internal.appointments")) > 0,
);
const result = spawnSync(
  process.execPath,
  [
    "local/workspace/install-agenda.mjs",
    process.argv[2],
    "20261205031747_reserve_practice_configuration.sql",
  ],
  { stdio: "inherit" },
);
assert.equal(result.status, 0);
assert.deepEqual(versions(), [...before, "20261205031747"]);
assert.equal(summary(), data);
const after = JSON.parse(functions());
for (const [name, config] of Object.entries(original))
  assert.deepEqual(after[name], config, name);
assert.equal(
  sql("select count(*) from reserve_internal.practice_configuration_changes"),
  "0",
);
console.log(
  "Passed populated v54 to v55 upgrade. Preserved",
  relations.length,
  "tables and",
  Object.keys(original).length,
  "existing routine owner, ACL and security-mode records.",
);
