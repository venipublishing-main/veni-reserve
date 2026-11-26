-- Website adoption candidate following the 37-version integrated ledger.
begin;
grant reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_lifecycle_executor;

create or replace function reserve_internal.transition_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_status text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  return reserve_internal.change_appointment(target,booking,expected,request_key,'status_changed',null,null,null,null,null,new_status);
end $$;

create function reserve_internal.check_in_appointment(target uuid, booking uuid, expected integer, request_key uuid, receipt_only boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read')
     or not reserve_internal.appointment_authority(target,'appointments.read_all')
     or not reserve_internal.appointment_authority(target,'appointments.update_all') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if current_setting('transaction_isolation') <> 'serializable' then
    raise exception using errcode='PT503',message='transaction_unavailable';
  end if;
  if num_nonnulls(target,booking,expected,request_key,receipt_only) <> 5 or expected < 1 then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  if receipt_only and not exists (
    select from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
      and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='status_changed'
      and r.request_key=check_in_appointment.request_key
  ) then return '{"recorded":false}'; end if;
  -- M4 verifies the complete fingerprint on recovery. Its locked transition graph
  -- has exactly one incoming edge to CHECKED_IN, from SCHEDULED.
  return reserve_internal.transition_operator_appointment(target,booking,expected,request_key,'CHECKED_IN');
end $$;
alter function reserve_internal.check_in_appointment(uuid,uuid,integer,uuid,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_check_in_appointment(target uuid,booking uuid,expected integer,request_key uuid,receipt_only boolean)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.check_in_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function reserve_internal.check_in_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_check_in_appointment(uuid,uuid,integer,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.check_in_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_check_in_appointment(uuid,uuid,integer,uuid,boolean) to authenticated;
revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
