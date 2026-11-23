-- Forward migration candidate for the Website ledger, after the operator creation transaction.
begin;
grant reserve_booking_executor,reserve_schedule_executor to postgres;
create role reserve_lifecycle_executor nologin noinherit nobypassrls;
grant reserve_lifecycle_executor to postgres;
grant usage on schema reserve,reserve_internal to reserve_lifecycle_executor;

-- Creation and moves use one authoritative selection and snapshot calculation.
create type reserve_internal.booking_assignment as (
  staff_id uuid, service_id uuid, location_id uuid, start_ms bigint,
  service_name text, staff_name text, location_name text, practitioner_timezone text, location_timezone text,
  price_minor_units bigint, currency text, duration_minutes integer, buffer_before_minutes integer,
  buffer_after_minutes integer, notice_minutes integer, horizon_days integer, grid_minutes integer
);
create function reserve_internal.resolve_booking_assignment(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, moving_appointment uuid) returns reserve_internal.booking_assignment
language plpgsql volatile security invoker set search_path='' as $$
declare
  roster jsonb; staff_row jsonb; d jsonb; site_zone text; day date; stamp timestamptz; person uuid;
  policy reserve_internal.operator_booking_policies; reason text; first_reason text; snap record; result jsonb;
begin
  select coalesce(l.timezone_override,b.timezone) into site_zone from reserve_internal.locations l
    join reserve_internal.tenant_business_settings b using(tenant_id) where l.tenant_id=target and l.id=location;
  if site_zone is null or not exists(select from reserve_internal.services s where s.tenant_id=target and s.id=service)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if not exists(select from reserve_internal.operator_booking_locations l join reserve_internal.operator_booking_services s
    using(tenant_id,location_id) where l.tenant_id=target and l.location_id=location and s.service_id=service
    and not l.hours_required and not l.capacity_required and not s.resources_required)
    then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  stamp:=to_timestamp(start_ms/1000.0);
  if selection='NAMED' then
    day:=(stamp at time zone (reserve_internal.read_practitioner_schedule(target,practitioner,null)->>'timezone'))::date;
    d:=reserve_internal.read_service_day(target,service,practitioner,location,day,selection);
    roster:=jsonb_build_array(jsonb_build_object('staff_id',practitioner,'sort_order',0,'days',jsonb_build_array(d),'timezone',d->>'timezone'));
  else
    day:=(stamp at time zone site_zone)::date;
    roster:=reserve_internal.read_no_preference_day(target,service,location,day)->'candidates';
  end if;
  for staff_row in select value from jsonb_array_elements(roster) order by (value->>'sort_order')::int,(value->>'staff_id')::uuid loop
    person:=(staff_row->>'staff_id')::uuid;
    if selection='NO_PREFERENCE' then
      select value into strict d from jsonb_array_elements(staff_row->'days')
        where (value->>'date')::date=(stamp at time zone (staff_row->>'timezone'))::date;
    end if;
    if (d->>'eligible')::boolean is distinct from true then reason:='ineligible';
    else
      select * into policy from reserve_internal.operator_booking_policies p where p.tenant_id=target and p.staff_id=person;
      if not found or policy.external_busy_required then reason:='required_source_unavailable';
      else
        reason:=reserve_internal.booking_minute_reason(d,start_ms,policy.grid_minutes);
        if reason is null and exists(select from reserve_internal.appointments a where a.tenant_id=target and a.staff_id=person
          and a.id is distinct from moving_appointment
          and reserve_internal.consumes_capacity(a.status) and a.occupied && int8range(
            resolve_booking_assignment.start_ms-(d->>'buffer_before_minutes')::bigint*60000,
            resolve_booking_assignment.start_ms+((d->>'duration_minutes')::bigint+(d->>'buffer_after_minutes')::bigint)*60000,'[)'))
          then reason:='capacity_conflict'; end if;
      end if;
    end if;
    if reason is null then exit; end if;
    first_reason:=coalesce(first_reason,reason);
    person:=null;
  end loop;
  if person is null then raise exception using errcode='PT409',message=coalesce(first_reason,'ineligible'); end if;

  select s.name as service_name, coalesce(p.public_display_name,p.name) as staff_name,l.name as location_name,
    coalesce(e.price_override_minor_units,s.price_minor_units) as price,coalesce(s.currency_override,b.default_currency) as currency
    into strict snap from reserve_internal.services s join reserve_internal.staff_members p on p.tenant_id=s.tenant_id and p.id=person
    join reserve_internal.locations l on l.tenant_id=s.tenant_id and l.id=location
    join reserve_internal.tenant_business_settings b on b.tenant_id=s.tenant_id
    join reserve_internal.eligibility_links e on e.tenant_id=s.tenant_id and e.kind='STAFF_SERVICE' and e.enabled and e.staff_id=p.id and e.service_id=s.id
    where s.tenant_id=target and s.id=service;
  -- The projection uses the statement clock. Reapply M3's same inclusive window
  -- immediately before the write so time spent waiting cannot relax minimum notice.
  result:=reserve_internal.booking_window(reserve_internal.operator_commit_time(),site_zone,
    (d#>>'{booking_window,min_notice_minutes}')::int,(d#>>'{booking_window,max_advance_days}')::int);
  if result->>'earliest' is null or result->>'latest' is null then
    raise exception using errcode='PT409',message='policy_unavailable';
  end if;
  if start_ms<(result->>'earliest')::numeric or start_ms>(result->>'latest')::numeric then
    raise exception using errcode='PT409',message='booking_window';
  end if;
  return row(person,service,location,start_ms,snap.service_name,snap.staff_name,snap.location_name,d->>'timezone',site_zone,
    snap.price,case when snap.price is not null then snap.currency end,(d->>'duration_minutes')::int,
    (d->>'buffer_before_minutes')::int,(d->>'buffer_after_minutes')::int,
    (d#>>'{booking_window,min_notice_minutes}')::int,(d#>>'{booking_window,max_advance_days}')::int,policy.grid_minutes)::reserve_internal.booking_assignment;
end $$;
revoke all on function reserve_internal.resolve_booking_assignment(uuid,uuid,uuid,bigint,text,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.resolve_booking_assignment(uuid,uuid,uuid,bigint,text,uuid,uuid) to reserve_booking_executor,reserve_lifecycle_executor;
grant select(id) on reserve_internal.appointments to reserve_booking_executor;

create or replace function reserve_internal.create_operator_appointment(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; assignment reserve_internal.booking_assignment;
  result jsonb; generation_at_commit bigint;
begin
  if not reserve_internal.operator_can_book(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(service,location,start_ms,selection,customer,request_key)<>6 or start_ms%60000<>0
    or start_ms not between 0 and 253402127999999 or selection not in ('NAMED','NO_PREFERENCE')
    or ((selection='NAMED')<>(practitioner is not null)) then raise exception using errcode='PT400',message='invalid_input'; end if;
  fingerprint:=jsonb_build_array(1,service,location,start_ms,selection,practitioner,customer);
  select * into prior from reserve_internal.operator_booking_requests r where r.tenant_id=target and r.actor_user_id=actor
    and r.request_key=create_operator_appointment.request_key;
  if found then
    if prior.fingerprint<>fingerprint then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
    result:=reserve_internal.initial_booking_result(target,prior.appointment_id);
    if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    return result;
  end if;
  -- Shared with all relevant catalogue/schedule writers. A changed fence after snapshot
  -- acquisition yields 40001. Only successful new requests retain this update.
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target returning generation into generation_at_commit;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  insert into reserve_internal.operator_booking_requests values(target,actor,request_key,reserve_internal.current_membership_id(target),generation_at_commit,fingerprint,booking);

  if not exists(select from reserve_internal.customers c where c.tenant_id=target and c.id=customer)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  assignment:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,selection,practitioner,null);
  ref:='VR-'||upper(substr(replace(booking::text,'-',''),1,20));
  insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,
    booking_source,action_source,actor_user_id,revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,
    price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    values(booking,target,ref,assignment.staff_id,service,location,'SCHEDULED','NOT_REQUIRED','ADMIN','ADMIN',actor,1,
      assignment.service_name,assignment.staff_name,assignment.location_name,assignment.practitioner_timezone,assignment.location_timezone,
      assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,
      assignment.buffer_after_minutes,assignment.notice_minutes,assignment.horizon_days,assignment.grid_minutes,start_ms);
  insert into reserve_internal.booking_participants values(target,booking,customer,'PRIMARY');
  insert into reserve_internal.appointment_outbox(tenant_id,appointment_id,event_type,revision) values(target,booking,'appointment.created',1);
  result:=reserve_internal.initial_booking_result(target,booking);
  if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  return result;
exception
  when serialization_failure or deadlock_detected then raise exception using errcode='40001',message='retry_transaction';
  when exclusion_violation then raise exception using errcode='PT409',message='capacity_conflict';
  when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
  when sqlstate 'PT403' or sqlstate 'PT400' or sqlstate 'PT409' or sqlstate 'PT503' then raise;
  when query_canceled then raise exception using errcode='PT503',message='transaction_unavailable';
  when others then raise exception using errcode='PT503',message='transaction_unavailable';
end $$;


-- All creation events remain at revision one. A mutation event must reference a later journal revision.
alter table reserve_internal.appointment_outbox
  drop constraint appointment_outbox_event_type_check,
  drop constraint appointment_outbox_revision_check,
  add constraint appointment_outbox_type_revision check (
    (event_type='appointment.created' and revision=1) or
    (event_type in ('appointment.rescheduled','appointment.cancelled','appointment.status_changed',
                    'appointment.confirmation_changed') and revision>1));

create table reserve_internal.appointment_mutation_receipts (
  tenant_id uuid not null,
  actor_user_id uuid not null,
  operation text not null check(operation in ('rescheduled','cancelled','status_changed','confirmation_changed')),
  request_key uuid not null,
  fingerprint jsonb not null,
  appointment_id uuid not null,
  revision integer not null check(revision>1),
  reason text,
  primary key(tenant_id,actor_user_id,operation,request_key),
  unique(tenant_id,appointment_id,revision),
  foreign key(tenant_id,appointment_id,revision) references reserve_internal.appointment_history(tenant_id,appointment_id,revision),
  foreign key(tenant_id,actor_user_id) references reserve.memberships(tenant_id,user_id),
  check (case when operation='cancelled' then reason is not null and reason in
    ('CUSTOMER_REQUEST','BUSINESS_REQUEST','DUPLICATE','OTHER') else reason is null end)
);
alter table reserve_internal.appointment_mutation_receipts enable row level security;
revoke all on reserve_internal.appointment_mutation_receipts from public,anon,authenticated,service_role;
create trigger immutable_mutation_receipt before update or delete or truncate on reserve_internal.appointment_mutation_receipts
  for each statement execute function reserve_internal.reject_mutation();

grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
  reserve_internal.has_capability(uuid,text),reserve_internal.tenant_access_enabled(uuid),
  reserve_internal.consumes_capacity(reserve_internal.appointment_status),
  reserve_internal.appointment_transition(reserve_internal.appointment_status,reserve_internal.appointment_status),
  reserve_internal.read_practitioner_schedule(uuid,uuid,date),reserve_internal.read_service_day(uuid,uuid,uuid,uuid,date,text),
  reserve_internal.read_no_preference_day(uuid,uuid,uuid,date),reserve_internal.booking_minute_reason(jsonb,bigint,integer),
  reserve_internal.unique_booking_instant(timestamp,text),reserve_internal.wall_instants(timestamp,text),reserve_internal.booking_evaluation_time(),
  reserve_internal.booking_window(timestamptz,text,integer,integer),reserve_internal.operator_commit_time() to reserve_lifecycle_executor;
grant select(id,status) on reserve.tenants to reserve_lifecycle_executor;
create policy lifecycle_tenant on reserve.tenants for select to reserve_lifecycle_executor
  using (status='ACTIVE' and reserve_internal.tenant_access_enabled(id));
create function reserve_internal.appointment_authority(target uuid, capability text) returns boolean
language sql stable security invoker set search_path='' as $$
  select reserve_internal.schedule_actor() is not null and reserve_internal.current_membership_id(target) is not null
    and exists(select from reserve.tenants t where t.id=target and t.status='ACTIVE')
    and reserve_internal.has_capability(target,capability)
$$;
revoke all on function reserve_internal.appointment_authority(uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.appointment_authority(uuid,text) to reserve_lifecycle_executor;

grant select on reserve_internal.appointments,reserve_internal.operator_booking_policies,reserve_internal.operator_booking_locations,
  reserve_internal.operator_booking_services,reserve_internal.appointment_mutation_receipts to reserve_lifecycle_executor;
grant select(tenant_id,generation),update(generation) on reserve_internal.operator_booking_gates to reserve_lifecycle_executor;
grant select(tenant_id,id,name,public_display_name) on reserve_internal.staff_members to reserve_lifecycle_executor;
grant select(tenant_id,id,name,price_minor_units,currency_override) on reserve_internal.services to reserve_lifecycle_executor;
grant select(tenant_id,id,name,timezone_override) on reserve_internal.locations to reserve_lifecycle_executor;
grant select(tenant_id,timezone,default_currency) on reserve_internal.tenant_business_settings to reserve_lifecycle_executor;
grant select(tenant_id,kind,staff_id,service_id,enabled,price_override_minor_units) on reserve_internal.eligibility_links to reserve_lifecycle_executor;
grant select(tenant_id,appointment_id,revision,new_snapshot) on reserve_internal.appointment_history to reserve_lifecycle_executor;
grant insert on reserve_internal.appointment_mutation_receipts,reserve_internal.appointment_outbox,
  reserve_internal.appointment_history to reserve_lifecycle_executor;
grant update(status,confirmation,revision,actor_user_id,action_source,staff_id,service_id,location_id,start_ms,service_name,
  staff_name,location_name,practitioner_timezone,location_timezone,price_minor_units,currency,duration_minutes,
  buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes) on reserve_internal.appointments to reserve_lifecycle_executor;
do $policies$
declare t text;
begin
  foreach t in array array['operator_booking_locations','operator_booking_services','operator_booking_policies',
    'staff_members','services','locations','tenant_business_settings','eligibility_links'] loop
    execute format('create policy move_subjects on reserve_internal.%I for select to reserve_lifecycle_executor
      using (reserve_internal.appointment_authority(tenant_id,''appointments.update_all''))',t);
  end loop;
  foreach t in array array['appointments','appointment_history','operator_booking_gates'] loop
    execute format('create policy operator_read on reserve_internal.%I for select to reserve_lifecycle_executor
      using (reserve_internal.appointment_authority(tenant_id,''appointments.read_all''))',t);
  end loop;
end $policies$;
create policy operator_mutate on reserve_internal.appointments for update to reserve_lifecycle_executor
  using (reserve_internal.appointment_authority(tenant_id,'appointments.update_all') or reserve_internal.appointment_authority(tenant_id,'appointments.cancel_all'))
  with check (action_source='ADMIN' and actor_user_id=reserve_internal.schedule_actor() and reserve_internal.appointment_authority(tenant_id,
    case when status='CANCELLED' then 'appointments.cancel_all' else 'appointments.update_all' end));
create policy mutation_fence on reserve_internal.operator_booking_gates for update to reserve_lifecycle_executor
  using (reserve_internal.appointment_authority(tenant_id,'appointments.update_all') or reserve_internal.appointment_authority(tenant_id,'appointments.cancel_all'))
  with check (reserve_internal.appointment_authority(tenant_id,'appointments.update_all') or reserve_internal.appointment_authority(tenant_id,'appointments.cancel_all'));
create policy mutation_history on reserve_internal.appointment_history for insert to reserve_lifecycle_executor
  with check (revision>1 and action_source='ADMIN' and actor_user_id=reserve_internal.schedule_actor() and
    reserve_internal.appointment_authority(tenant_id,case when 'cancelled'=any(actions) then 'appointments.cancel_all' else 'appointments.update_all' end));
create policy mutation_event on reserve_internal.appointment_outbox for insert to reserve_lifecycle_executor
  with check (revision>1 and reserve_internal.appointment_authority(tenant_id,
    case when event_type='appointment.cancelled' then 'appointments.cancel_all' else 'appointments.update_all' end));
create policy mutation_receipt_insert on reserve_internal.appointment_mutation_receipts for insert to reserve_lifecycle_executor
  with check (actor_user_id=reserve_internal.schedule_actor() and reserve_internal.appointment_authority(tenant_id,
    case when operation='cancelled' then 'appointments.cancel_all' else 'appointments.update_all' end));
create policy mutation_receipt_read on reserve_internal.appointment_mutation_receipts for select to reserve_lifecycle_executor
  using (actor_user_id=reserve_internal.schedule_actor() and reserve_internal.appointment_authority(tenant_id,
    case when operation='cancelled' then 'appointments.cancel_all' else 'appointments.update_all' end));

-- Shared internal command. Only the four fixed-signature entry points can select a command.
create function reserve_internal.change_appointment(target uuid, booking uuid, expected integer, request_key uuid,
  operation text, service uuid, location uuid, start_ms bigint, selection text, practitioner uuid, value text) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor();
  prior reserve_internal.appointment_mutation_receipts;
  current_row reserve_internal.appointments;
  assignment reserve_internal.booking_assignment;
  fingerprint jsonb:=jsonb_build_array(1,booking,expected,service,location,start_ms,selection,practitioner,value);
  next_status reserve_internal.appointment_status;
  next_confirmation reserve_internal.appointment_confirmation;
  committed integer;
begin
  if not reserve_internal.appointment_authority(target,'appointments.read_all') or not reserve_internal.appointment_authority(target,
      case when operation='cancelled' then 'appointments.cancel_all' else 'appointments.update_all' end) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(booking,expected,request_key)<>3 or expected<1 then raise exception using errcode='PT400',message='invalid_input'; end if;
  if operation='rescheduled' and (start_ms is null or start_ms%60000<>0 or start_ms not between 0 and 253402127999999
    or selection is null or selection not in ('NAMED','NO_PREFERENCE') or (selection='NAMED')<>(practitioner is not null)) then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  select * into prior from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target and r.actor_user_id=actor
    and r.operation=change_appointment.operation and r.request_key=change_appointment.request_key;
  if found then
    if prior.fingerprint<>fingerprint then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
    return jsonb_build_object('appointment_id',prior.appointment_id,'revision',prior.revision,'operation',operation);
  end if;
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  select * into current_row from reserve_internal.appointments where tenant_id=target and id=booking for update;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if current_row.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
  if not reserve_internal.consumes_capacity(current_row.status) then raise exception using errcode='PT409',message='invalid_state'; end if;

  case operation
  when 'rescheduled' then
    if current_row.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
    assignment:=reserve_internal.resolve_booking_assignment(target,coalesce(service,current_row.service_id),
      coalesce(location,current_row.location_id),start_ms,selection,practitioner,booking);
    if assignment is not distinct from row(
      current_row.staff_id,current_row.service_id,current_row.location_id,current_row.start_ms,
      current_row.service_name,current_row.staff_name,current_row.location_name,current_row.practitioner_timezone,
      current_row.location_timezone,current_row.price_minor_units,current_row.currency,
      current_row.duration_minutes,current_row.buffer_before_minutes,current_row.buffer_after_minutes,
      current_row.notice_minutes,current_row.horizon_days,current_row.grid_minutes
    )::reserve_internal.booking_assignment then raise exception using errcode='PT409',message='no_change'; end if;
    update reserve_internal.appointments set
      staff_id=assignment.staff_id, service_id=assignment.service_id, location_id=assignment.location_id,
      start_ms=assignment.start_ms, service_name=assignment.service_name, staff_name=assignment.staff_name,
      location_name=assignment.location_name, practitioner_timezone=assignment.practitioner_timezone,
      location_timezone=assignment.location_timezone, price_minor_units=assignment.price_minor_units,
      currency=assignment.currency, duration_minutes=assignment.duration_minutes,
      buffer_before_minutes=assignment.buffer_before_minutes, buffer_after_minutes=assignment.buffer_after_minutes,
      notice_minutes=assignment.notice_minutes, horizon_days=assignment.horizon_days,
      grid_minutes=assignment.grid_minutes,
      actor_user_id=actor, action_source='ADMIN',revision=expected+1
      where tenant_id=target and id=booking and revision=expected returning revision into committed;
  when 'confirmation_changed' then
    if value is null or value not in ('NOT_REQUIRED','PENDING','CONFIRMED','DECLINED') then
      raise exception using errcode='PT400',message='invalid_input'; end if;
    next_confirmation:=value::reserve_internal.appointment_confirmation;
    if next_confirmation=current_row.confirmation then raise exception using errcode='PT409',message='no_change'; end if;
    update reserve_internal.appointments set confirmation=next_confirmation,actor_user_id=actor,action_source='ADMIN',revision=expected+1
      where tenant_id=target and id=booking and revision=expected returning revision into committed;
  when 'cancelled','status_changed' then
    if operation='cancelled' then
      if value is null or value not in ('CUSTOMER_REQUEST','BUSINESS_REQUEST','DUPLICATE','OTHER') then
        raise exception using errcode='PT400',message='invalid_input'; end if;
      next_status:='CANCELLED';
    else
      if value is null or value not in ('CHECKED_IN','IN_PROGRESS','COMPLETED','NO_SHOW') then
        raise exception using errcode='PT400',message='invalid_input'; end if;
      next_status:=value::reserve_internal.appointment_status;
    end if;
    if not reserve_internal.appointment_transition(current_row.status,next_status) then
      raise exception using errcode='PT409',message='invalid_state'; end if;
    update reserve_internal.appointments set status=next_status,actor_user_id=actor,action_source='ADMIN',revision=expected+1
      where tenant_id=target and id=booking and revision=expected returning revision into committed;
  else raise exception using errcode='PT400',message='unsupported_operation';
  end case;
  if committed is null then raise exception using errcode='PT409',message='revision_conflict'; end if;
  insert into reserve_internal.appointment_mutation_receipts(tenant_id,actor_user_id,operation,request_key,fingerprint,appointment_id,revision,reason)
    values(target,actor,operation,request_key,fingerprint,booking,committed,case when operation='cancelled' then value end);
  insert into reserve_internal.appointment_outbox(tenant_id,appointment_id,event_type,revision)
    values(target,booking,'appointment.'||operation,committed);
  return jsonb_build_object('appointment_id',booking,'revision',committed,'operation',operation);
exception
  when serialization_failure or deadlock_detected then raise exception using errcode='40001',message='retry_transaction';
  when exclusion_violation then raise exception using errcode='PT409',message='capacity_conflict';
  when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
  when sqlstate 'PT403' or sqlstate 'PT400' or sqlstate 'PT409' or sqlstate 'PT503' then raise;
  when query_canceled or others then raise exception using errcode='PT503',message='transaction_unavailable';
end $$;
revoke all on function reserve_internal.change_appointment(uuid,uuid,integer,uuid,text,uuid,uuid,bigint,text,uuid,text)
  from public,anon,authenticated,service_role;
grant execute on function reserve_internal.change_appointment(uuid,uuid,integer,uuid,text,uuid,uuid,bigint,text,uuid,text)
  to reserve_lifecycle_executor;

grant create on schema reserve_internal to reserve_lifecycle_executor;
create function reserve_internal.operator_appointment(target uuid, booking uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if not reserve_internal.appointment_authority(target,'appointments.read_all') then raise exception using errcode='PT403',message='unauthorized'; end if;
  select jsonb_build_object('appointment_id',id,'booking_ref',booking_ref,'revision',revision,'status',status,'confirmation',confirmation,
    'staff_id',staff_id,'service_id',service_id,'location_id',location_id,'start_ms',start_ms,'service_end_ms',service_end_ms) into result
    from reserve_internal.appointments where tenant_id=target and id=booking;
  if result is null then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  return result;
end $$;
create function reserve_internal.reschedule_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, service uuid, location uuid, start_ms bigint, selection text, practitioner uuid) returns jsonb
language sql volatile security definer set search_path='' as $$
  select reserve_internal.change_appointment($1,$2,$3,$4,'rescheduled',$5,$6,$7,$8,$9,null)
$$;
alter function reserve_internal.reschedule_operator_appointment(uuid,uuid,integer,uuid,uuid,uuid,bigint,text,uuid) owner to reserve_lifecycle_executor;
create function public.reserve_reschedule_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, service uuid, location uuid, start_ms bigint, selection text, practitioner uuid) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.reschedule_operator_appointment($1,$2,$3,$4,$5,$6,$7,$8,$9)
$$;
revoke all on function public.reserve_reschedule_operator_appointment(uuid,uuid,integer,uuid,uuid,uuid,bigint,text,uuid),reserve_internal.reschedule_operator_appointment(uuid,uuid,integer,uuid,uuid,uuid,bigint,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_reschedule_operator_appointment(uuid,uuid,integer,uuid,uuid,uuid,bigint,text,uuid),reserve_internal.reschedule_operator_appointment(uuid,uuid,integer,uuid,uuid,uuid,bigint,text,uuid) to authenticated;

create function reserve_internal.cancel_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, reason text) returns jsonb
language sql volatile security definer set search_path='' as $$
  select reserve_internal.change_appointment($1,$2,$3,$4,'cancelled',null,null,null,null,null,$5)
$$;
alter function reserve_internal.cancel_operator_appointment(uuid,uuid,integer,uuid,text) owner to reserve_lifecycle_executor;
create function public.reserve_cancel_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, reason text) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.cancel_operator_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function public.reserve_cancel_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.cancel_operator_appointment(uuid,uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_cancel_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.cancel_operator_appointment(uuid,uuid,integer,uuid,text) to authenticated;

create function reserve_internal.transition_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_status text) returns jsonb
language sql volatile security definer set search_path='' as $$
  select reserve_internal.change_appointment($1,$2,$3,$4,'status_changed',null,null,null,null,null,$5)
$$;
alter function reserve_internal.transition_operator_appointment(uuid,uuid,integer,uuid,text) owner to reserve_lifecycle_executor;
create function public.reserve_transition_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_status text) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.transition_operator_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function public.reserve_transition_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.transition_operator_appointment(uuid,uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_transition_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.transition_operator_appointment(uuid,uuid,integer,uuid,text) to authenticated;

create function reserve_internal.confirm_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_confirmation text) returns jsonb
language sql volatile security definer set search_path='' as $$
  select reserve_internal.change_appointment($1,$2,$3,$4,'confirmation_changed',null,null,null,null,null,$5)
$$;
alter function reserve_internal.confirm_operator_appointment(uuid,uuid,integer,uuid,text) owner to reserve_lifecycle_executor;
create function public.reserve_confirm_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_confirmation text) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.confirm_operator_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function public.reserve_confirm_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.confirm_operator_appointment(uuid,uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_confirm_operator_appointment(uuid,uuid,integer,uuid,text),reserve_internal.confirm_operator_appointment(uuid,uuid,integer,uuid,text) to authenticated;

alter function reserve_internal.operator_appointment(uuid,uuid) owner to reserve_lifecycle_executor;
create function public.reserve_operator_appointment(target uuid, booking uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.operator_appointment($1,$2)
$$;
revoke all on function public.reserve_operator_appointment(uuid,uuid),reserve_internal.operator_appointment(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_operator_appointment(uuid,uuid),reserve_internal.operator_appointment(uuid,uuid) to authenticated;

revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_booking_executor,reserve_schedule_executor,reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
