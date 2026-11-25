-- Website adoption candidate after the shared M2 ledger and M3 actor contract.
-- Keep the original entry points, owners, ACLs, OIDs and transaction settings.
begin;
-- Use the same transaction-scoped DDL membership as the Website M2 ledger.
grant reserve_bootstrap_executor, reserve_settings_executor, reserve_theme_executor,
  reserve_location_executor, reserve_service_executor, reserve_staff_executor to postgres;

grant execute on function reserve_internal.schedule_actor() to
  reserve_bootstrap_executor, reserve_settings_executor, reserve_theme_executor,
  reserve_location_executor, reserve_service_executor, reserve_staff_executor;

-- The setup list is SECURITY INVOKER. Its caller may ask only for its own
-- admitted actor; no underlying Auth relations or client registry are granted.
grant execute on function reserve_internal.schedule_actor() to authenticated;

-- Replace only the actor expression inside the canonical operation, including
-- delegates callable by SQL roles. Fingerprint the reviewed source so that a
-- divergent Website ledger aborts atomically instead of rewriting unknown SQL.
do $admission$
declare
  entry record;
  operation regprocedure;
  definition text;
  body text;
  old_actor text;
  new_actor text;
begin
  for entry in select * from (values
    ('reserve_internal.bootstrap_setup_tenant(uuid)','efe7da854389d48b87232ae0d6c2a399'),
    ('reserve_internal.create_tenant_theme(uuid,text,jsonb)','e299f3723fe48144f821f0ab969ee505'),
    ('reserve_internal.list_tenant_eligibility(uuid)','1e251ee03bf3bafeae12d9a77245901e'),
    ('reserve_internal.list_tenant_locations(uuid)','123d9baa7a1145bb8bc589fcd6070140'),
    ('reserve_internal.list_tenant_services(uuid)','8aba4b9b5ef6e2e8ef12564088f0f58e'),
    ('reserve_internal.list_tenant_staff(uuid)','0267abef63d3fda035335f851b278e20'),
    ('reserve_internal.list_tenant_themes(uuid)','fd04c68bfe607ae2ca5a81b2de3b56f6'),
    ('reserve_internal.read_tenant_business_settings(uuid)','0a0b1e76234b24320cd4529ba2b7171b'),
    ('reserve_internal.read_tenant_theme(uuid,uuid)','ef437aa1a55a0b390a22cac70386ba8b'),
    ('reserve_internal.read_tenant_theme_revision(uuid,uuid,integer)','09fa97d6560811f9971cec1d53ecddd5'),
    ('public.reserve_list_setup_tenants()','a0b5016bceb2d25a6d93f76cdfe0a036'),
    ('reserve_internal.save_tenant_business_settings(uuid,integer,text,text,text,text,text,text)','e3e7709c912e968474f139e550339e5e'),
    ('reserve_internal.save_tenant_eligibility(uuid,uuid,integer,jsonb)','e955e13e116fb72e95b9e604345b519d'),
    ('reserve_internal.save_tenant_location(uuid,uuid,integer,jsonb)','7c50d1219251f8202418fd3d3d895d9e'),
    ('reserve_internal.save_tenant_service(uuid,uuid,integer,jsonb)','14de209282610ebf127d0773f3e7100a'),
    ('reserve_internal.save_tenant_staff(uuid,uuid,integer,jsonb)','922a44aea12518e5472e4d1a2c12797d'),
    ('reserve_internal.save_tenant_theme_revision(uuid,uuid,integer,jsonb)','d1f2ba07f4121ef516759f9b9f792a3c')
  ) as reviewed(signature, body_md5)
  loop
    operation := entry.signature::regprocedure;
    select p.prosrc, pg_get_functiondef(p.oid) into strict body, definition
      from pg_proc p where p.oid=operation;
    if md5(replace(body,chr(13),'')) <> entry.body_md5 then
      raise exception 'Unexpected canonical definition for %', entry.signature;
    end if;
    old_actor := 'reserve_internal.authenticated_session_user()';
    new_actor := 'reserve_internal.schedule_actor()';
    if entry.signature like '%tenant_business_settings(%' then
      -- Preserve M2 rejection of conflicting legacy identity claims as well.
      old_actor := 'reserve_internal.settings_actor()';
      new_actor := '(case when reserve_internal.schedule_actor() is not null then reserve_internal.settings_actor() end)';
    end if;
    if array_length(string_to_array(body,old_actor),1) <> 2 then
      raise exception 'Expected exactly one actor evaluation in %', entry.signature;
    end if;
    execute replace(definition, old_actor, new_actor);
  end loop;
end
$admission$;
revoke reserve_bootstrap_executor, reserve_settings_executor, reserve_theme_executor,
  reserve_location_executor, reserve_service_executor, reserve_staff_executor from postgres;
notify pgrst,'reload schema';
commit;
