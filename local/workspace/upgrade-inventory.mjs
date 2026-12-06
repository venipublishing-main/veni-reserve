import { sql } from "../practitioner-schedules/fixture.mjs";
export const relations = sql(
  "select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('reserve','reserve_internal') order by 1",
).split(/\r?\n/);
const columns = JSON.parse(
  sql(
    "select jsonb_object_agg(rel,cols) from (select format('%I.%I',table_schema,table_name) rel,string_agg(quote_ident(column_name),',' order by ordinal_position) cols from information_schema.columns where table_schema in ('reserve','reserve_internal') group by 1) q",
  ),
);
export const summary = () =>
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
export const functions = () =>
  sql(
    "select jsonb_object_agg(p.oid::regprocedure::text,jsonb_build_array(pg_get_userbyid(proowner),prosecdef,proconfig,(select jsonb_object_agg(case when a.grantee=0 then 'PUBLIC' else pg_get_userbyid(a.grantee) end,jsonb_build_array(a.privilege_type,a.is_grantable,pg_get_userbyid(a.grantor))) from aclexplode(coalesce(proacl,acldefault('f',p.proowner))) a))) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('reserve','reserve_internal') or (n.nspname='public' and p.proname like 'reserve_%')",
  );
export const security = () =>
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
