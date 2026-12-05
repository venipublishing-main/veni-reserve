// Run after the v54 populated guest/reception regression lane.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import process from "node:process";
import console from "node:console";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { sql, ok, rpc } from "../practitioner-schedules/fixture.mjs";
const versions = () =>
  sql(
    "select string_agg(version,',' order by version) from supabase_migrations.schema_migrations",
  ).split(",");
const operational=process.argv.includes("--operational");
const next=operational?"20261205122542_reserve_operational_review.sql":"20261205031747_reserve_practice_configuration.sql";
const before = versions();
assert.equal(before.length,operational?55:54);
// When the operator starts a fresh v54 rehearsal, create one historic visit
// using the same isolated M4 fixture and the original reviewed booking writer.
// CI already has populated guest, booking and decision history at this point.
if (process.argv.includes("--seed-v54")) {
  const { withEngine, fixedCommitClock, at } = await import(
    "../practitioner-schedules/engine-fixture.mjs"
  );
  await withEngine(async (f) =>
    fixedCommitClock(async () => {
      const { target, customer, service, location, token } = f,
        practitioner = await f.add();
      sql(
        "begin isolation level serializable;insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname,email) values('" +
          target +
          "','" +
          customer +
          "','Avery','Test','historical@example.invalid');commit",
      );
      const start_ms = at(12, 9),
        selected = {
          target,
          customer,
          service,
          location,
          practitioner,
          start_ms,
        };
      const offer = await ok(await rpc(token, "creation_review", selected));
      const written = await ok(
        await rpc(token, "commit_creation", {
          ...selected,
          review: offer.review,
          request_key: randomUUID(),
          receipt_only: false,
        }),
      );
      assert.ok(written.appointment_id);
    }),
  );
}

const relations = sql(
  "select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('reserve','reserve_internal') order by 1",
).split(/\r?\n/);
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
    "select jsonb_object_agg(p.oid::regprocedure::text,jsonb_build_array(pg_get_userbyid(proowner),prosecdef,proconfig,(select jsonb_object_agg(case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,jsonb_build_array(a.privilege_type,a.is_grantable,pg_get_userbyid(a.grantor))) from aclexplode(coalesce(proacl,acldefault('f',p.proowner))) a))) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('reserve','reserve_internal') or (n.nspname='public' and p.proname like 'reserve_%')",
  );
const security = () =>
  JSON.parse(
    sql(`
  select jsonb_object_agg(key,value) from (
    select 'policy:'||schemaname||'.'||tablename||'.'||policyname as key,
      jsonb_build_array(permissive,roles,cmd,qual,with_check) as value from pg_policies
      where schemaname in ('reserve','reserve_internal')
    union all select 'relation:'||c.oid::regclass::text,jsonb_build_array(c.relowner,c.relrowsecurity,c.relforcerowsecurity)
      from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('reserve','reserve_internal') and c.relkind='r'
    union all select 'grant:'||c.oid::regclass::text||':'||a.grantee||':'||a.privilege_type,to_jsonb(a.is_grantable)
      from pg_class c join pg_namespace n on n.oid=c.relnamespace cross join lateral aclexplode(c.relacl) a
      where n.nspname in ('reserve','reserve_internal') and c.relkind='r'
  ) authority`),
  );
const previousSecurity = security();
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
    next,
  ],
  { stdio: "inherit" },
);
assert.equal(result.status, 0);
assert.deepEqual(versions(), [...before, next.split("_")[0]]);
assert.equal(summary(), data);
const afterSecurity = security();
for (const [key, prior] of Object.entries(previousSecurity))
  assert.deepEqual(afterSecurity[key], prior, key);
const after = JSON.parse(functions());
const sharedChecks = new Set([
  "reserve_internal.schedule_actor()",
  "reserve_internal.current_membership_id(uuid)",
  "reserve_internal.tenant_access_enabled(uuid)",
  "reserve_internal.has_capability(uuid,text)",
]);
for (const [name, config] of Object.entries(original)) {
  const expected = globalThis.structuredClone(config);
  if(operational){
    const added=["schedule_actor()","has_capability(uuid,text)","tenant_access_enabled(uuid)","read_availability_day(uuid,uuid,uuid,date)","read_practitioner_schedule(uuid,uuid,date)","booking_minute_reason(jsonb,bigint,integer)","unique_booking_instant(timestamp without time zone,text)","wall_instants(timestamp without time zone,text)"];
    if(added.some(fn=>"reserve_internal."+fn===name))expected[3].reserve_impact_reader=["EXECUTE",false,expected[0]];
    assert.deepEqual(after[name],expected,name);
    continue;
  }
  if (
    sharedChecks.has(name) ||
    name === "reserve_internal.can_manage_capture(uuid)"
  )
    expected[3].reserve_practice_manager = ["EXECUTE", false, "postgres"];
  if (sharedChecks.has(name))
    expected[3].reserve_team_executor = ["EXECUTE", false, "postgres"];
  assert.deepEqual(after[name], expected, name);
}
assert.equal(
  sql(operational?"select count(*) from reserve_internal.appointment_followups":"select count(*) from reserve_internal.practice_configuration_changes"),
  "0",
);
const ledgerDir = join(process.argv[2], "supabase/migrations");
const manifest = readdirSync(ledgerDir)
  .filter((file) => file.endsWith(".sql"))
  .sort()
  .map((file) => ({
    version: file.split("_")[0],
    file,
    sha256: createHash("sha256")
      .update(
        readFileSync(join(ledgerDir, file), "utf8").replaceAll("\r\n", "\n"),
      )
      .digest("hex"),
  }));
assert.deepEqual(
  manifest.map((row) => row.version),
  versions(),
);
mkdirSync(".tmp/practice-browser", { recursive: true });
writeFileSync(
  operational?".tmp/practice-browser/operational-upgrade.json":".tmp/practice-browser/populated-upgrade.json",
  JSON.stringify(
    {
      before: before.length,
      after: manifest.length,
      tablesCompared: relations.length,
      existingRoutines: Object.keys(original).length,
      existingPoliciesOwnersAndGrants: Object.keys(previousSecurity).length,
      manifest,
    },
    null,
    2,
  ),
);
console.log(
  "Passed populated upgrade",before.length,manifest.length,"preserving",
  relations.length,
  "tables and",
  Object.keys(original).length,
  "existing routine owner, ACL and security-mode records.",
);
