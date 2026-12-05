import assert from "node:assert/strict";
import console from "node:console";
import { sql } from "../practitioner-schedules/fixture.mjs";
const role = "reserve_impact_reader";
assert.equal(
  sql(
    "select rolcanlogin or rolsuper or rolbypassrls or rolinherit or rolcreaterole from pg_roles where rolname='" +
      role +
      "'",
  ),
  "f",
);
assert.equal(
  sql(
    "select count(*) from pg_auth_members where (roleid='" +
      role +
      "'::regrole or member='" +
      role +
      "'::regrole) and not (member='postgres'::regrole and grantor='supabase_admin'::regrole and admin_option and not inherit_option and not set_option)",
  ),
  "0",
);
const routines = [
  ["reserve_internal.impact_access(uuid)", "postgres", false, false],
  ["reserve_internal.visit_impact(uuid,uuid)", "postgres", false, false],
  [
    "reserve_internal.review_impacts(uuid,bigint,uuid,boolean)",
    role,
    true,
    true,
  ],
  [
    "reserve_internal.record_followup(uuid,uuid,integer,text,text,uuid)",
    role,
    true,
    true,
  ],
  [
    "public.reserve_review_impacts(uuid,bigint,uuid,boolean)",
    "postgres",
    false,
    true,
  ],
  [
    "public.reserve_record_followup(uuid,uuid,integer,text,text,uuid)",
    "postgres",
    false,
    true,
  ],
  [
    "reserve_internal.practice_team(uuid,text,uuid,text,text,text,uuid)",
    "reserve_team_executor",
    true,
    true,
  ],
];
for (const [name, owner, definer, authenticated] of routines) {
  const result = JSON.parse(
    sql(
      "select json_build_array(pg_get_userbyid(proowner),prosecdef,has_function_privilege('authenticated',oid,'execute'),has_function_privilege('anon',oid,'execute'),has_function_privilege('service_role',oid,'execute'),exists(select from unnest(proconfig) v where v='search_path=\"\"')) from pg_proc where oid='" +
        name +
        "'::regprocedure",
    ),
  );
  assert.deepEqual(
    result,
    [owner, definer, authenticated, false, false, true],
    name,
  );
}
const table = "reserve_internal.appointment_followups";
assert.equal(
  sql(
    "select relrowsecurity from pg_class where oid='" + table + "'::regclass",
  ),
  "t",
);
for (const principal of ["anon", "authenticated", "service_role"])
  assert.equal(
    sql(
      "select has_any_column_privilege('" +
        principal +
        "','" +
        table +
        "','SELECT,INSERT,UPDATE') or has_table_privilege('" +
        principal +
        "','" +
        table +
        "','DELETE,TRUNCATE')",
    ),
    "f",
    principal,
  );
assert.equal(
  sql(
    "select string_agg(policyname,',' order by policyname) from pg_policies where policyname in ('impact_active','impact_visits','impact_history','impact_contact','team_reinstatement_history','team_issuer_permissions','team_reassign','team_reactivate')",
  ),
  "impact_active,impact_contact,impact_history,impact_visits,team_issuer_permissions,team_reactivate,team_reassign,team_reinstatement_history",
);
console.log(
  "PASS all seven operational routine boundaries, private follow-up ACL/RLS, eight policies and NOLOGIN role membership",
);
