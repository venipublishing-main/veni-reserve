-- Website adoption candidate following the accepted 44-version ledger.
begin;
grant reserve_lifecycle_executor to postgres;
create or replace function reserve_internal.reschedule_operator_appointment(
  target uuid, booking uuid, expected integer, request_key uuid, service uuid,
  location uuid, start_ms bigint, selection text, practitioner uuid
) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare
  prior reserve_internal.appointment_mutation_receipts;
begin
  perform reserve_internal.require_move_authority(target);
  select r.* into prior from reserve_internal.appointment_mutation_receipts r
    where r.tenant_id=target and r.actor_user_id=reserve_internal.schedule_actor()
      and r.operation='rescheduled' and r.request_key=reschedule_operator_appointment.request_key;
  if not found then
    raise exception using errcode='PT409',message='reviewed_rescheduling_required';
  end if;
  if prior.fingerprint is distinct from jsonb_build_array(
      1,booking,expected,service,location,start_ms,selection,practitioner,null::text) then
    raise exception using errcode='PT409',message='idempotency_conflict';
  end if;
  return jsonb_build_object('appointment_id',prior.appointment_id,'revision',prior.revision,'operation',prior.operation);
end $$;
revoke reserve_lifecycle_executor from postgres;
commit;
