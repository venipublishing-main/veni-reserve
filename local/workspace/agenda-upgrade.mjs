// Run on the populated 30-version regression ledger, independently of clean installation.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import { sql } from "../practitioner-schedules/fixture.mjs";
import { snapshot } from "../published-catalogue/form-upgrade.mjs";

const schemas =
  "'reserve','reserve_internal','public','reserve_sample','performance','performance_internal','veni_account_entitlements','veni_account_routing','veni_account_session'";
const tables = sql(
  `select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in (${schemas}) or (schemaname='auth' and tablename='users') order by 1`,
).split(/\r?\n/);
assert.equal(
  sql(
    "select exists(select from reserve_internal.appointments) and exists(select from reserve.memberships)",
  ),
  "t",
);
const catalog = () => ({
  functions: sql(
    `select p.oid,p.proowner,md5(pg_get_functiondef(p.oid)) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in (${schemas}) and p.prokind='f' order by 1`,
  ),
  execute:
    sql(`select p.oid::regprocedure,coalesce(r.rolname,'PUBLIC'),a.privilege_type,a.is_grantable from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    cross join lateral aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a left join pg_roles r on r.oid=a.grantee where n.nspname in (${schemas}) order by 1,2,3,4`),
  policies: sql(
    `select oid,polrelid,polname,polroles,polcmd,polpermissive,coalesce(pg_get_expr(polqual,polrelid),''),coalesce(pg_get_expr(polwithcheck,polrelid),'') from pg_policy order by 1`,
  ),
  grants: sql(
    `select c.oid,c.relowner,c.relacl from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in (${schemas}) and c.relkind in ('r','v','S') order by 1`,
  ),
  columns: sql(
    `select table_schema,table_name,column_name,grantor,grantee,privilege_type,is_grantable from information_schema.column_privileges where table_schema in (${schemas}) order by 1,2,3,4,5,6,7`,
  ),
  memberships: sql(
    "select roleid::regrole,member::regrole,grantor::regrole,admin_option,inherit_option,set_option from pg_auth_members order by 1,2,3",
  ),
});
const before = catalog(),
  rows = snapshot(tables);
execFileSync(
  process.execPath,
  ["local/workspace/install-agenda.mjs", process.argv[2]],
  { stdio: "inherit" },
);
assert.equal(snapshot(tables), rows);
const after = catalog();
for (const name of Object.keys(before)) {
  const lines = (text) => text.split(/\r?\n/).filter(Boolean);
  const current = new Set(lines(after[name]));
  for (const row of lines(before[name]))
    assert.ok(current.has(row), name + " changed: " + row);
  const previous = new Set(lines(before[name]));
  const extra = lines(after[name]).filter((line) => !previous.has(line));
  if (name === "memberships")
    assert.deepEqual(extra.sort(), [
      "reserve_agenda_reader|postgres|supabase_admin|t|f|f",
      "reserve_staff_link_manager|postgres|supabase_admin|t|f|f",
    ]);
  if (name === "execute")
    assert.ok(
      extra.every(
        (row) =>
          /^(public\.)?reserve_(today_agenda|set_staff_user_link)\(|^reserve_internal\.(today_agenda|set_staff_user_link)\(/.test(
            row,
          ) ||
          /^reserve_internal\.(has_capability|schedule_actor|wall_instants)\(.*\)\|reserve_(agenda_reader|staff_link_manager)\|EXECUTE\|f$/.test(
            row,
          ),
      ),
    );
  if (name === "functions") assert.equal(extra.length, 4);
  if (name === "grants") assert.equal(extra.length, 1);
  if (name === "columns")
    assert.ok(
      extra.every(
        (row) =>
          row.includes("staff_user_links") ||
          /reserve_agenda_reader|reserve_staff_link_manager/.test(row),
      ),
    );
  if (name === "policies")
    assert.ok(
      extra.every((row) => /\|(agenda_|manage_links_|link_member)/.test(row)),
    );
  console.log(
    "Preserved existing",
    name,
    previous.size,
    "additions",
    extra.length,
  );
}
console.log(
  "PASS populated version 31 preserved",
  tables.length,
  "relations and existing authority",
);
