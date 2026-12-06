-- Website candidate following the scoped projection. Enrollment is an offline,
-- environment-specific decision. Existing practices have no enrollment row.
begin;
grant reserve_admission_reader,reserve_booking_fence_executor to postgres;
create table reserve_internal.named_desk_envelopes (
 tenant_id uuid primary key references reserve.tenants(id),
 location_id uuid not null,
 first_membership uuid not null references reserve.memberships(id),
 second_membership uuid not null references reserve.memberships(id),
 check(first_membership<>second_membership),
 foreign key(tenant_id,location_id) references reserve_internal.locations(tenant_id,id)
);
alter table reserve_internal.named_desk_envelopes enable row level security;
revoke all on reserve_internal.named_desk_envelopes from public,anon,authenticated,service_role;
grant select(tenant_id) on reserve_internal.named_desk_envelopes to reserve_admission_reader;
create policy admission_enrollment on reserve_internal.named_desk_envelopes for select to reserve_admission_reader using(true);
create trigger operator_booking_fence after insert or update or delete on reserve_internal.named_desk_envelopes
 for each row execute function reserve_internal.advance_booking_fence();

-- A positive seat check only restricts the existing tenant-authorized writer.
-- Configuration in excess of the pilot envelope closes new allocations.
create function reserve_internal.permitted_named_desk(target uuid,site uuid,mode text) returns boolean
language sql stable security definer set search_path='' as $$
 select coalesce(mode='NAMED' and site=e.location_id
   and reserve_internal.current_membership_id(target) in (e.first_membership,e.second_membership)
   and (select count(*) from (select 1 from reserve_internal.staff_members
      where tenant_id=target and status='ACTIVE' limit 6) staff)<=5
   and not exists(select from reserve_internal.locations where tenant_id=target and status='ACTIVE' and id<>e.location_id),false)
   from reserve_internal.named_desk_envelopes e where e.tenant_id=target
$$;
alter function reserve_internal.permitted_named_desk(uuid,uuid,text) owner to postgres;
revoke all on function reserve_internal.permitted_named_desk(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.permitted_named_desk(uuid,uuid,text) to reserve_booking_executor,reserve_lifecycle_executor;

-- Make the live subject and membership independent initplans in each lookup.
-- The role, membership and tenant predicates are identical to the shared baseline.
create or replace function reserve_internal.current_membership_id(tenant_uuid uuid) returns uuid
language sql stable security definer set search_path='' as $$
 select m.id from reserve.memberships m join reserve.users u on u.id=m.user_id
 where u.id=(select reserve_internal.business_user_id()) and m.tenant_id=tenant_uuid and m.status='ACTIVE'
$$;
create or replace function reserve_internal.has_capability(tenant_uuid uuid,permission_code text) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select from reserve.membership_roles mr join reserve.roles r on r.id=mr.role_id
   join reserve.role_permissions rp on rp.role_id=r.id
   where mr.membership_id=(select reserve_internal.current_membership_id(tenant_uuid))
   and (r.kind='SYSTEM' or (r.kind='CUSTOM' and r.tenant_id=tenant_uuid))
   and rp.permission_code=has_capability.permission_code)
$$;

create or replace function reserve_internal.booking_admission(target uuid,service uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with business as (select revision,default_mode,suspended from reserve_internal.booking_admission_changes
    where tenant_id=target order by revision desc limit 1),
  override as (select service_mode from reserve_internal.booking_admission_changes
    where tenant_id=target and service_id=service order by revision desc limit 1)
  select jsonb_build_object('revision',coalesce(b.revision,0),'default_mode',coalesce(b.default_mode,'STAFF_ONLY'),
    'suspended',coalesce(b.suspended,false),'service_mode',o.service_mode,'effective',
    case when b.suspended then 'SUSPENDED' when exists(select from reserve_internal.named_desk_envelopes e where e.tenant_id=target) then 'STAFF_ONLY' else coalesce(o.service_mode,b.default_mode,'STAFF_ONLY') end)
  from (values(1)) seed(i) left join business b on true left join override o on true
$$;

create or replace function reserve_internal.write_reviewed_booking(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid, review text, receipt_only boolean,capture jsonb) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; assignment reserve_internal.booking_assignment;
  result jsonb; generation_at_commit bigint; issued bigint; now_seconds bigint; label text; business_zone text; answers jsonb; form jsonb; item jsonb; val jsonb; expected_review text;
  enrolled boolean;
  assisted boolean:=coalesce(review like '3.%.%.%',false); channel text:=capture->>'channel';
begin
  if not reserve_internal.operator_can_book(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(service,location,start_ms,selection,customer,request_key)<>6 or start_ms%60000<>0
    or start_ms not between 0 and 253402127999999 or selection not in ('NAMED','NO_PREFERENCE')
    or ((selection='NAMED')<>(practitioner is not null)) then raise exception using errcode='PT400',message='invalid_input'; end if;
  fingerprint:=jsonb_build_array(1,service,location,start_ms,selection,practitioner,customer);
  if assisted then
    if capture is not null and octet_length(capture::text)>24576 then raise exception using errcode='PT400',message='invalid_input'; end if;
    if selection<>'NAMED' or review !~ '^3[.][0-9]{1,12}([.][0-9a-f]{64}){3}$' then raise exception using errcode='PT400',message='invalid_input'; end if;
    fingerprint:=jsonb_build_array(3,service,location,start_ms,selection,practitioner,customer,review);
    if capture is not null and split_part(review,'.',3)<>reserve_internal.capture_proof(target,customer,service,location,practitioner,start_ms,capture) then
      raise exception using errcode='PT409',message='idempotency_conflict'; end if;

  elsif capture is not null then raise exception using errcode='PT400',message='invalid_input';
  elsif review is not null then
    if selection<>'NAMED' or review !~ '^[0-9]{1,12}[.][0-9a-f]{64}$' then raise exception using errcode='PT400',message='invalid_input'; end if;
    fingerprint:=jsonb_build_array(2,service,location,start_ms,selection,practitioner,customer,review);
  end if;
  select * into prior from reserve_internal.operator_booking_requests r where r.tenant_id=target and r.actor_user_id=actor
    and r.request_key=write_reviewed_booking.request_key;
  if found then
    if prior.fingerprint<>fingerprint then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
    result:=reserve_internal.initial_booking_result(target,prior.appointment_id);
    if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    return result;
  end if;
  if review is null then raise exception using errcode='PT409',message='reviewed_creation_required'; end if;
  if receipt_only is true then return jsonb_build_object('recorded',false); end if;
  if receipt_only is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  -- An explicit expired-attempt reconciliation may carry only the journal proof. It can
  -- return an existing receipt or retire a permanently expired offer, never create.
  if assisted and capture is null then
    if split_part(review,'.',5)<>reserve_internal.assisted_mac(jsonb_build_array('expiry-v3',actor,target,customer,service,location,
        practitioner,start_ms,left(review,length(review)-65))) then raise exception using errcode='PT400',message='invalid_input'; end if;
    if floor(extract(epoch from reserve_internal.operator_commit_time()))<=split_part(review,'.',2)::bigint+600 then
      raise exception using errcode='PT409',message='offer_still_current';
    end if;
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
    if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
    return jsonb_build_object('expired',true);
  end if;
  if assisted then
    label:=reserve_internal.creation_customer_label(target,customer);
    form:=reserve_internal.creation_requirements(target,customer,service,location);
    answers:=reserve_internal.check_capture(form,capture);
  else label:=reserve_internal.creation_subject(target,customer,service,location);
  end if;
  -- NULL means this tenant has no enrollment. Preserve its canonical writer.
  enrolled:=reserve_internal.permitted_named_desk(target,location,selection);
  if enrolled is false then raise exception using errcode='PT409',message='operating_envelope'; end if;
  if enrolled then
    select generation into generation_at_commit from reserve_internal.operator_booking_gates
      where tenant_id=target for share;
  else
    update reserve_internal.operator_booking_gates set generation=generation+1
      where tenant_id=target returning generation into generation_at_commit;
  end if;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  insert into reserve_internal.operator_booking_requests values(target,actor,request_key,reserve_internal.current_membership_id(target),generation_at_commit,fingerprint,booking);

  if not exists(select from reserve_internal.customers c where c.tenant_id=target and c.id=customer)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  assignment:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,case when selection='NAMED' then 'WORKSPACE_NAMED' else selection end,practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  issued:=split_part(review,'.',case when assisted then 2 else 1 end)::bigint;
  expected_review:=reserve_internal.creation_stamp(target,customer,label,assignment,business_zone,issued);
  if assisted then expected_review:=reserve_internal.assisted_stamp(target,customer,service,location,practitioner,start_ms,capture,expected_review); end if;
  now_seconds:=floor(extract(epoch from reserve_internal.operator_commit_time()));
  if issued>now_seconds or now_seconds-issued>600 or
    review is distinct from expected_review then
    raise exception using errcode='PT409',message='offer_changed';
  end if;
  ref:='VR-'||upper(substr(replace(booking::text,'-',''),1,20));
  insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,
    booking_source,action_source,actor_user_id,revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,
    price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    values(booking,target,ref,assignment.staff_id,service,location,'SCHEDULED',case when review is not null and (select cfg.attendance_required from reserve_internal.operator_booking_services cfg where cfg.tenant_id=target and cfg.location_id=location and cfg.service_id=service) then 'PENDING'::reserve_internal.appointment_confirmation else 'NOT_REQUIRED'::reserve_internal.appointment_confirmation end,'ADMIN','ADMIN',actor,1,
      assignment.service_name,assignment.staff_name,assignment.location_name,assignment.practitioner_timezone,assignment.location_timezone,
      assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,
      assignment.buffer_after_minutes,assignment.notice_minutes,assignment.horizon_days,assignment.grid_minutes,start_ms);
  insert into reserve_internal.booking_participants values(target,booking,customer,'PRIMARY');
  if assisted then
    insert into reserve_internal.booking_people_context(tenant_id,appointment_id,primary_customer_id,booker_customer_id,
      destination_kind,destination,booker_name,participant_name,channel,recording_user_id,recording_membership_id)
      values(target,booking,customer,customer,form->>'contact',capture->>'destination',label,label,channel,actor,reserve_internal.current_membership_id(target));
    for item in select * from jsonb_array_elements(form->'items') loop
      val:=answers->('item_'||(item->>'id')||'_'||(item->>'revision'));
      if val is null then continue; end if;
      if item->>'family'='question' then
        insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,channel)
          values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,val,channel);
      else
        insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,channel)
          values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,val::boolean,channel);
      end if;
    end loop;
  end if;
  insert into reserve_internal.appointment_outbox(tenant_id,appointment_id,event_type,revision) values(target,booking,'appointment.created',1);
  result:=reserve_internal.initial_booking_result(target,booking);
  if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  return result;
exception
  when serialization_failure or deadlock_detected then raise exception using errcode='40001',message='retry_transaction';
  when exclusion_violation then raise exception using errcode='PT409',message='capacity_conflict';
  when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
  when sqlstate 'PT403' or sqlstate 'PT400' or sqlstate 'PT409' or sqlstate 'PT503' then raise;
  when query_canceled then raise log 'Reserve operator commit cancelled (%)',sqlstate; raise exception using errcode='PT503',message='transaction_unavailable';
  when others then raise log 'Reserve operator commit failed (%)',sqlstate; raise exception using errcode='PT503',message='transaction_unavailable';
end
$$;

create or replace function reserve_internal.change_appointment(target uuid, booking uuid, expected integer, request_key uuid,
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
  -- Only an unenrolled tenant yields NULL. Obtain the gate before locking the
  -- appointment, whose current location is needed to authorize a move.
  if reserve_internal.permitted_named_desk(target,null,null) is null then
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
  else
    perform generation from reserve_internal.operator_booking_gates where tenant_id=target for share;
  end if;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  select * into current_row from reserve_internal.appointments where tenant_id=target and id=booking for update;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if current_row.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
  if not reserve_internal.consumes_capacity(current_row.status) then raise exception using errcode='PT409',message='invalid_state'; end if;

  case operation
  when 'rescheduled' then
    if current_row.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
    if reserve_internal.permitted_named_desk(target,coalesce(location,current_row.location_id),selection) is false then
      raise exception using errcode='PT409',message='operating_envelope';
    end if;
    assignment:=reserve_internal.resolve_booking_assignment(target,coalesce(service,current_row.service_id),
      coalesce(location,current_row.location_id),start_ms,case when selection='NAMED' then 'WORKSPACE_NAMED' else selection end,practitioner,booking);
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
end
$$;
revoke reserve_admission_reader,reserve_booking_fence_executor from postgres;
notify pgrst,'reload schema';
commit;
