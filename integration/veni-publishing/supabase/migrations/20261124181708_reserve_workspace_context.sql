-- Website adoption candidate. Reuse the registered Reserve client predicate from M3.
begin;
create role reserve_workspace_reader nologin noinherit nobypassrls;
grant reserve_workspace_reader to postgres;
grant usage on schema reserve, reserve_internal to reserve_workspace_reader;
grant execute on function reserve_internal.schedule_actor(), reserve_internal.has_capability(uuid,text),
  reserve_internal.tenant_access_enabled(uuid) to reserve_workspace_reader;
grant select (id,status) on reserve.tenants to reserve_workspace_reader;
grant select (tenant_id, display_name, timezone, default_currency, default_locale, staff_member_plural)
  on reserve_internal.tenant_business_settings to reserve_workspace_reader;
create policy workspace_identity on reserve.tenants for select to reserve_workspace_reader
  using ((select reserve_internal.schedule_actor()) is not null and reserve_internal.has_capability(id,'tenant.read'));
create policy workspace_identity_settings on reserve_internal.tenant_business_settings for select to reserve_workspace_reader
  using ((select reserve_internal.schedule_actor()) is not null and reserve_internal.tenant_access_enabled(tenant_id)
    and reserve_internal.has_capability(tenant_id,'tenant.read'));

create function reserve_internal.workspace_context(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare choices jsonb; selected_id uuid := target; selected jsonb;
begin
  if reserve_internal.schedule_actor() is null then return '{"error":"access_denied"}'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name)
    order by s.display_name nulls last,t.id),'[]') into choices
    from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id;
  if selected_id is null and jsonb_array_length(choices)=1 then selected_id := (choices->0->>'id')::uuid; end if;
  if selected_id is not null then
    select jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name,'timezone',s.timezone,
      'locale',s.default_locale,'currency',s.default_currency,'staffPlural',s.staff_member_plural,
      'capabilities', coalesce((select jsonb_agg(code order by code) from unnest(array[
        'tenant.read','tenant.settings_manage','calendar.read_all','calendar.read_own','appointments.read_all',
        'appointments.read_own','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;
grant create on schema reserve_internal to reserve_workspace_reader;
alter function reserve_internal.workspace_context(uuid) owner to reserve_workspace_reader;
revoke create on schema reserve_internal from reserve_workspace_reader;
revoke reserve_workspace_reader from postgres;
create function public.reserve_workspace_context(target uuid default null) returns jsonb
language sql stable security invoker set search_path='' as $$ select reserve_internal.workspace_context(target) $$;
revoke all on function reserve_internal.workspace_context(uuid), public.reserve_workspace_context(uuid)
  from public,anon,authenticated,service_role;
grant execute on function reserve_internal.workspace_context(uuid), public.reserve_workspace_context(uuid) to authenticated;
notify pgrst,'reload schema';
commit;
