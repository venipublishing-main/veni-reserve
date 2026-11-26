-- Website adoption candidate following the 39-version integrated ledger.
begin;
grant reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_lifecycle_executor;

create function reserve_internal.complete_service_appointment(target uuid, booking uuid, expected integer, request_key uuid, receipt_only boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare prior boolean; visit record; result jsonb;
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
  select exists (
    select from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
      and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='status_changed'
      and r.request_key=complete_service_appointment.request_key
  ) into prior;
  if not prior then
    if receipt_only then return '{"recorded":false}'; end if;
    select a.revision,a.status into visit from reserve_internal.appointments a
      where a.tenant_id=target and a.id=booking;
    if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
    if visit.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
    if visit.status<>'IN_PROGRESS' then raise exception using errcode='PT409',message='invalid_state'; end if;
  end if;

  -- M4 checks the full fingerprint on a hit, or locks and compares the reviewed
  -- revision on the same serializable snapshot before recording the transition.
  result := reserve_internal.transition_operator_appointment(target,booking,expected,request_key,'COMPLETED');
  if prior and not exists (
    select from reserve_internal.appointment_history h where h.tenant_id=target
      and h.appointment_id=booking and h.revision=expected and h.new_snapshot->>'status'='IN_PROGRESS'
  ) then
    -- A legacy SCHEDULED -> COMPLETED receipt cannot attest to this narrower action.
    raise exception using errcode='PT409',message='idempotency_conflict';
  end if;
  return result || jsonb_build_object('target_status','COMPLETED');
end $$;
alter function reserve_internal.complete_service_appointment(uuid,uuid,integer,uuid,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_complete_service_appointment(target uuid,booking uuid,expected integer,request_key uuid,receipt_only boolean)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.complete_service_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function reserve_internal.complete_service_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_complete_service_appointment(uuid,uuid,integer,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.complete_service_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_complete_service_appointment(uuid,uuid,integer,uuid,boolean) to authenticated;
revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
