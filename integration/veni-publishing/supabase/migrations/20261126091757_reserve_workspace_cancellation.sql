-- Website-owned adoption candidate after the 40-version integrated ledger.
begin;
grant reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_lifecycle_executor;

-- Every historical caller, including replay, passes through this delegate.
create or replace function reserve_internal.cancel_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, reason text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  return reserve_internal.change_appointment(target,booking,expected,request_key,'cancelled',null,null,null,null,null,reason);
end $$;

grant reserve_workspace_reader to postgres;
create or replace function reserve_internal.workspace_context(target uuid) returns jsonb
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
        'appointments.read_own','appointments.update_all','appointments.cancel_all','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;
revoke reserve_workspace_reader from postgres;

create function reserve_internal.cancel_scheduled_appointment(target uuid, booking uuid, expected integer, request_key uuid, reason text, receipt_only boolean)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read')
     or not reserve_internal.appointment_authority(target,'appointments.read_all')
     or not reserve_internal.appointment_authority(target,'appointments.cancel_all') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if current_setting('transaction_isolation')<>'serializable' then
    raise exception using errcode='PT503',message='transaction_unavailable';
  end if;
  if num_nonnulls(booking,expected,request_key,reason,receipt_only)<>5 or expected<1
     or reason not in ('CUSTOMER_REQUEST','BUSINESS_REQUEST','DUPLICATE','OTHER') then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  if receipt_only and not exists (
    select from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
      and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='cancelled'
      and r.request_key=cancel_scheduled_appointment.request_key
  ) then return '{"recorded":false}'; end if;
  -- On a hit M4 validates the reason and full fingerprint before touching the fence.
  -- On a miss M4 locks the appointment, checks its revision and requires SCHEDULED.
  return reserve_internal.cancel_operator_appointment(target,booking,expected,request_key,reason)
       || jsonb_build_object('reason',reason);
end $$;
alter function reserve_internal.cancel_scheduled_appointment(uuid,uuid,integer,uuid,text,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_cancel_scheduled_appointment(target uuid,booking uuid,expected integer,request_key uuid,reason text,receipt_only boolean)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.cancel_scheduled_appointment($1,$2,$3,$4,$5,$6)
$$;
revoke all on function reserve_internal.cancel_scheduled_appointment(uuid,uuid,integer,uuid,text,boolean),
  public.reserve_cancel_scheduled_appointment(uuid,uuid,integer,uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.cancel_scheduled_appointment(uuid,uuid,integer,uuid,text,boolean),
  public.reserve_cancel_scheduled_appointment(uuid,uuid,integer,uuid,text,boolean) to authenticated;
revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
