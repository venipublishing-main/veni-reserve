-- Website adoption candidate, after lifecycle-bound Staff decisions.
begin;
grant reserve_agenda_reader,reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_agenda_reader,reserve_lifecycle_executor;
-- Keep the existing operator contract, including its all-scope boundary.
create or replace function reserve_internal.operator_appointment(target uuid, booking uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if not reserve_internal.has_capability(target,'tenant.read') or not reserve_internal.appointment_authority(target,'appointments.read_all') then raise exception using errcode='PT403',message='unauthorized'; end if;
  select jsonb_build_object('appointment_id',id,'booking_ref',booking_ref,'revision',revision,'status',status,'confirmation',confirmation,
    'staff_id',staff_id,'service_id',service_id,'location_id',location_id,'start_ms',start_ms,'service_end_ms',service_end_ms) into result
    from reserve_internal.appointments where tenant_id=target and id=booking;
  if result is null then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  return result;
end $$;

grant select(booking_ref,duration_minutes,buffer_before_minutes,buffer_after_minutes,booking_source)
 on reserve_internal.appointments to reserve_agenda_reader;
grant select(tenant_id,appointment_id,revision,occurred_at,actions,new_snapshot)
 on reserve_internal.appointment_history to reserve_agenda_reader;
create policy detail_history on reserve_internal.appointment_history for select to reserve_agenda_reader
 using(reserve_internal.has_capability(tenant_id,'audit.read'));

create function reserve_internal.appointment_detail(target uuid,booking uuid,after_revision integer,expected_revision integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); own_staff uuid; all_visits boolean; entry record;
 zone text; customer text; events jsonb; more boolean:=false; result jsonb;
begin
 if actor is null or not reserve_internal.has_capability(target,'tenant.read') or
    not exists(select from reserve.tenants where id=target and status='ACTIVE') then return '{"error":"access_denied"}'; end if;
 all_visits:=reserve_internal.has_capability(target,'appointments.read_all');
 if not all_visits and not reserve_internal.has_capability(target,'appointments.read_own') then return '{"error":"access_denied"}'; end if;
 select l.staff_id into own_staff from reserve_internal.staff_user_links l join reserve_internal.staff_members s
   on (s.tenant_id,s.id)=(l.tenant_id,l.staff_id) where l.tenant_id=target and l.user_id=actor and l.revoked_at is null and s.status='ACTIVE';
 select a.booking_ref,a.revision,a.start_ms,a.service_end_ms,a.service_name,a.staff_id,a.staff_name,a.location_name,a.duration_minutes,
   a.buffer_before_minutes,a.buffer_after_minutes,a.status,a.confirmation,a.booking_source into entry
   from reserve_internal.appointments a where a.tenant_id=target and a.id=booking and (all_visits or a.staff_id=own_staff);
 if not found then return '{"error":"appointment_unavailable"}'; end if;
 if (after_revision is null)<>(expected_revision is null) or after_revision<1 or expected_revision<after_revision
   then return '{"error":"invalid_query"}'; end if;
 if expected_revision is not null and expected_revision<>entry.revision then return '{"error":"detail_changed"}'; end if;
 select timezone into zone from reserve_internal.tenant_business_settings where tenant_id=target;
 if zone is null then return '{"error":"dependency_unavailable"}'; end if;
 if reserve_internal.has_capability(target,'customers.read_all') or (entry.staff_id=own_staff and reserve_internal.has_capability(target,'customers.read_assigned')) then
   select c.given_name into customer from reserve_internal.booking_participants b join reserve_internal.customer_profiles c
    on (c.tenant_id,c.customer_id)=(b.tenant_id,b.customer_id) where b.tenant_id=target and b.appointment_id=booking;
 end if;
 result:=jsonb_strip_nulls(jsonb_build_object('reference',entry.booking_ref,'revision',entry.revision,'timezone',zone,
   'start',entry.start_ms,'end',entry.service_end_ms,'service',entry.service_name,'practitioner',entry.staff_name,'location',entry.location_name,
   'duration',entry.duration_minutes,'before',entry.buffer_before_minutes,'after',entry.buffer_after_minutes,'status',entry.status,
   'confirmation',entry.confirmation,'source',entry.booking_source,'participant',customer));
 if reserve_internal.has_capability(target,'audit.read') then
   with candidates as materialized (select revision,occurred_at,actions,
     case when actions && array['created','status','cancelled'] then new_snapshot->>'status' end as status,
     case when actions && array['created','confirmation'] then new_snapshot->>'confirmation' end as confirmation
     from reserve_internal.appointment_history where tenant_id=target and appointment_id=booking and revision>coalesce(after_revision,0)
     order by revision limit 11), page as (select * from candidates order by revision limit 10)
   select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('revision',revision,'time',occurred_at,'actions',actions,
    'status',status,'confirmation',confirmation)) order by revision),'[]'),(select count(*)>10 from candidates) into events,more from page;
   result:=result||jsonb_build_object('history',events,'more',more);
 end if;
 return result;
end $$;
alter function reserve_internal.appointment_detail(uuid,uuid,integer,integer) owner to reserve_agenda_reader;
create function public.reserve_appointment_detail(target uuid,booking uuid,after_revision integer default null,expected_revision integer default null)
returns jsonb language sql stable security invoker set search_path='' as $$select reserve_internal.appointment_detail($1,$2,$3,$4)$$;
revoke all on function reserve_internal.appointment_detail(uuid,uuid,integer,integer),public.reserve_appointment_detail(uuid,uuid,integer,integer)
 from public,anon,authenticated,service_role;
grant execute on function reserve_internal.appointment_detail(uuid,uuid,integer,integer),public.reserve_appointment_detail(uuid,uuid,integer,integer) to authenticated;
revoke create on schema reserve_internal from reserve_agenda_reader,reserve_lifecycle_executor;
revoke reserve_agenda_reader,reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
