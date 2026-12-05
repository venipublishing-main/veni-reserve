-- Website-owned forward candidate after v54. Public reads and reception approval
-- use the original named/public selection contract. Only authorized operator
-- creation and moves select the internal named channel.
begin;
-- Existing bookings retain their recorded attendance state.
alter table reserve_internal.operator_booking_services add column attendance_required boolean not null default false;
grant reserve_schedule_executor,reserve_booking_executor,reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_schedule_executor;

create or replace function reserve_internal.service_day_for_channel(target uuid, service uuid, practitioner uuid,
  location uuid, on_date date, mode text, internal_booking boolean)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare candidate record; identity jsonb;
begin
  if not reserve_internal.schedule_access(target,false) then
    raise insufficient_privilege using message='Service day unavailable';
  end if;
  if mode is null or mode not in ('NAMED','NO_PREFERENCE') or on_date is null
    or on_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Invalid service day';
  end if;

  select s.tenant_id,s.id as service_id,p.id as staff_id,l.id as location_id,
    case
      when s.status <> 'ACTIVE' then 'service_inactive'
      when p.status <> 'ACTIVE' then 'practitioner_inactive'
      when l.status <> 'ACTIVE' then 'location_inactive'
      when not internal_booking and not s.online_bookable then 'service_offline'
      when not internal_booking and not p.online_bookable then 'practitioner_offline'
      when not internal_booking and mode='NAMED' and not p.public_visible then 'practitioner_hidden'
      when mode='NO_PREFERENCE' and not p.no_preference_eligible then 'no_preference_disabled'
      when ss.enabled is null then 'staff_service_unavailable'
      when sl.enabled is null then 'staff_location_unavailable'
      when vl.enabled is null then 'service_location_unavailable'
      when not internal_booking and ss.online_bookable_override is false then 'staff_service_offline'
    end as reason,
    coalesce(ss.duration_override_minutes,s.duration_minutes) as duration_minutes,
    coalesce(ss.buffer_before_override_minutes,s.buffer_before_minutes) as buffer_before_minutes,
    coalesce(ss.buffer_after_override_minutes,s.buffer_after_minutes) as buffer_after_minutes,
    s.min_notice_minutes,s.max_advance_days,
    coalesce(s.min_notice_minutes,b.min_notice_minutes) as notice,
    coalesce(s.max_advance_days,b.max_advance_days) as horizon,
    coalesce(l.timezone_override,b.timezone) as location_timezone
    into candidate
    from reserve_internal.services s
    join reserve_internal.staff_members p on p.tenant_id=s.tenant_id and p.id=practitioner
    join reserve_internal.locations l on l.tenant_id=s.tenant_id and l.id=location
    left join reserve_internal.tenant_business_settings b on b.tenant_id=s.tenant_id
    left join reserve_internal.eligibility_links ss on ss.tenant_id=s.tenant_id and ss.kind='STAFF_SERVICE'
      and ss.staff_id=p.id and ss.service_id=s.id and ss.enabled
    left join reserve_internal.eligibility_links sl on sl.tenant_id=s.tenant_id and sl.kind='STAFF_LOCATION'
      and sl.staff_id=p.id and sl.location_id=l.id and sl.enabled
    left join reserve_internal.eligibility_links vl on vl.tenant_id=s.tenant_id and vl.kind='SERVICE_LOCATION'
      and vl.service_id=s.id and vl.location_id=l.id and vl.enabled
    where s.tenant_id=target and s.id=service;
  if not found then raise insufficient_privilege using message='Service day unavailable'; end if;

  identity := jsonb_build_object('tenant_id',candidate.tenant_id,'service_id',candidate.service_id,
    'staff_id',candidate.staff_id,'location_id',candidate.location_id,'date',on_date,'mode',mode);
  if candidate.reason is not null then
    return identity || jsonb_build_object('eligible',false,'reason',candidate.reason);
  end if;
  return reserve_internal.read_availability_day(target,practitioner,location,on_date)
    || identity || jsonb_build_object('eligible',true,'online_bookable',not internal_booking,
      'duration_minutes',candidate.duration_minutes,'buffer_before_minutes',candidate.buffer_before_minutes,
      'buffer_after_minutes',candidate.buffer_after_minutes,'min_notice_minutes',candidate.min_notice_minutes,
      'max_advance_days',candidate.max_advance_days,
      'booking_window',reserve_internal.booking_window(reserve_internal.booking_evaluation_time(),
        candidate.location_timezone,candidate.notice,candidate.horizon));
end $$;

alter function reserve_internal.service_day_for_channel(uuid,uuid,uuid,uuid,date,text,boolean) owner to reserve_schedule_executor;
revoke create on schema reserve_internal from reserve_schedule_executor;
revoke all on function reserve_internal.service_day_for_channel(uuid,uuid,uuid,uuid,date,text,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.service_day_for_channel(uuid,uuid,uuid,uuid,date,text,boolean) to reserve_booking_executor,reserve_lifecycle_executor;

create or replace function reserve_internal.read_service_day(target uuid, service uuid, practitioner uuid,
  location uuid, on_date date, mode text)
returns jsonb language sql stable security definer set search_path='' as $$
 select reserve_internal.service_day_for_channel(target,service,practitioner,location,on_date,mode,false)
$$;

create or replace function reserve_internal.resolve_booking_assignment(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, moving_appointment uuid) returns reserve_internal.booking_assignment
language plpgsql volatile security invoker set search_path='' as $$
declare
  roster jsonb; staff_row jsonb; d jsonb; site_zone text; day date; stamp timestamptz; person uuid;
  policy reserve_internal.operator_booking_policies; reason text; first_reason text; assignment reserve_internal.booking_assignment;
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
  if selection in ('NAMED','WORKSPACE_NAMED') then
    day:=(stamp at time zone (reserve_internal.read_practitioner_schedule(target,practitioner,null)->>'timezone'))::date;
    if selection='WORKSPACE_NAMED' then
      -- The underlying reader has no guest or authenticated EXECUTE grant.
      d:=reserve_internal.service_day_for_channel(target,service,practitioner,location,day,'NAMED',true);
    else
      d:=reserve_internal.read_service_day(target,service,practitioner,location,day,selection);
    end if;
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

  assignment := reserve_internal.booking_assignment_snapshot(target,service,location,person,start_ms,d,site_zone,policy.grid_minutes);
  perform reserve_internal.require_live_booking_window(start_ms,site_zone,assignment.notice_minutes,assignment.horizon_days);
  return assignment;
end $$;

create or replace function reserve_internal.creation_choices(target uuid,service uuid,location uuid,after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform reserve_internal.require_creation_selection(target);
  if location is not null and service is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(choices) order by id),'[]') from (
    select distinct case when service is null then s.id when location is null then l.id else p.id end id,
      case when service is null then s.name when location is null then l.name else coalesce(p.public_display_name,p.name) end label
    from reserve_internal.services s
    join reserve_internal.eligibility_links ss on ss.tenant_id=s.tenant_id and ss.service_id=s.id and ss.kind='STAFF_SERVICE' and ss.enabled
    join reserve_internal.staff_members p on (p.tenant_id,p.id)=(ss.tenant_id,ss.staff_id)
    join reserve_internal.eligibility_links sl on sl.tenant_id=p.tenant_id and sl.staff_id=p.id and sl.kind='STAFF_LOCATION' and sl.enabled
    join reserve_internal.locations l on (l.tenant_id,l.id)=(sl.tenant_id,sl.location_id)
    join reserve_internal.eligibility_links vl on vl.tenant_id=l.tenant_id and vl.location_id=l.id and vl.service_id=s.id and vl.kind='SERVICE_LOCATION' and vl.enabled
    where s.tenant_id=target and s.status='ACTIVE' and p.status='ACTIVE'
      and l.status='ACTIVE' and (service is null or s.id=service) and (location is null or l.id=location)
      and (after_id is null or (case when service is null then s.id when location is null then l.id else p.id end)>after_id)
    order by id limit 30) choices);
end $$;

create or replace function reserve_internal.move_practitioners(target uuid,booking uuid,expected integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare a reserve_internal.appointments; choices jsonb;
begin
  perform reserve_internal.require_move_authority(target);
  if not (reserve_internal.has_capability(target,'staff.read') and
     (reserve_internal.has_capability(target,'availability.read_all') or reserve_internal.has_capability(target,'availability.manage_all'))) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  select * into a from reserve_internal.appointments where tenant_id=target and id=booking;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if a.revision is distinct from expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
  if a.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',p.id,'label',coalesce(p.public_display_name,p.name))
    order by coalesce(p.public_display_name,p.name),p.id),'[]'::jsonb) into choices
  from reserve_internal.staff_members p
    join reserve_internal.eligibility_links ss on ss.tenant_id=p.tenant_id and ss.kind='STAFF_SERVICE'
      and ss.staff_id=p.id and ss.service_id=a.service_id and ss.enabled
    join reserve_internal.eligibility_links sl on sl.tenant_id=p.tenant_id and sl.kind='STAFF_LOCATION'
      and sl.staff_id=p.id and sl.location_id=a.location_id and sl.enabled
    join reserve_internal.eligibility_links vl on vl.tenant_id=p.tenant_id and vl.kind='SERVICE_LOCATION'
      and vl.service_id=a.service_id and vl.location_id=a.location_id and vl.enabled
    join reserve_internal.services s on s.tenant_id=p.tenant_id and s.id=a.service_id and s.status='ACTIVE'
    join reserve_internal.locations l on l.tenant_id=p.tenant_id and l.id=a.location_id and l.status='ACTIVE'
  where p.tenant_id=target and p.id<>a.staff_id and p.status='ACTIVE';
  return jsonb_build_object('current',a.staff_id,'revision',a.revision,'practitioners',choices);
end $$;

create or replace function reserve_internal.named_preview_projection(target uuid,booking uuid,expected integer,on_date date,destination uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare
  a reserve_internal.appointments; terms reserve_internal.appointments; person uuid; assignment reserve_internal.booking_assignment; d jsonb;
  zone text; business_zone text; day date; grid integer; starts bigint[]; display jsonb; stamp text;
  bucket bigint := floor(extract(epoch from reserve_internal.booking_evaluation_time())/180);
begin
  perform reserve_internal.require_move_authority(target);
  if not (reserve_internal.has_capability(target,'availability.read_all') or reserve_internal.has_capability(target,'availability.manage_all')) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  select * into a from reserve_internal.appointments where tenant_id=target and id=booking;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if a.revision is distinct from expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
  if a.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
  person := coalesce(destination,a.staff_id);
  if person<>a.staff_id and not reserve_internal.has_capability(target,'staff.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  zone := reserve_internal.read_practitioner_schedule(target,person,null)->>'timezone';
  day := coalesce(on_date,(to_timestamp(a.start_ms/1000.0) at time zone zone)::date);
  if day is null or day not between date '1900-01-01' and date '2100-12-31' then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  d := reserve_internal.service_day_for_channel(target,a.service_id,person,a.location_id,day,'NAMED',true);
  if (d->>'eligible')::boolean is distinct from true then raise exception using errcode='PT409',message='ineligible'; end if;
  terms := a;
  terms.staff_id := person;
  perform reserve_internal.check_move_terms(terms);
  select p.grid_minutes into grid from reserve_internal.operator_booking_policies p
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    where p.tenant_id=target and p.staff_id=person and l.location_id=a.location_id and s.service_id=a.service_id
    and not(p.external_busy_required or l.capacity_required or l.hours_required or s.resources_required);
  if grid is null or d#>>'{booking_window,earliest}' is null or d#>>'{booking_window,latest}' is null then
    raise exception using errcode='PT409',message='required_source_unavailable';
  end if;
  -- Enumerate M3 grid anchors in their own civil time. Its canonical minute predicate
  -- checks DST, buffered working coverage and the booking window for each candidate.
  starts:=reserve_internal.named_grid_starts(target,person,day,zone,grid,d,a.id,case when person=a.staff_id then a.start_ms end);
  if cardinality(starts)>0 then
    assignment := reserve_internal.booking_assignment_snapshot(target,a.service_id,a.location_id,person,starts[1],d,
      d#>>'{booking_window,timezone}',grid);
    if row(assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,assignment.buffer_after_minutes)
       is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes) then
      raise exception using errcode='PT409',message='terms_changed';
    end if;
    display := reserve_internal.move_display(to_jsonb(assignment));
    stamp := reserve_internal.move_digest(target,booking,expected,day,business_zone,jsonb_build_array(a.service_id,a.location_id,person,display),bucket);
  end if;
  return jsonb_build_object('date',day,'timezone',zone,'business_timezone',business_zone,'revision',a.revision,
    'service',a.service_id,'practitioner',person,'location',a.location_id,'starts',starts,'review',stamp,
    'original',reserve_internal.move_display(to_jsonb(a)),'proposed',display);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create or replace function reserve_internal.creation_day(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,on_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare d jsonb; grid integer; starts bigint[]; form jsonb;
begin
  form:=reserve_internal.creation_requirements(target,customer,service,location);
  if on_date is null or on_date not between date '1900-01-01' and date '2100-12-31' then
    raise exception using errcode='PT400',message='invalid_input'; end if;
  d:=reserve_internal.service_day_for_channel(target,service,practitioner,location,on_date,'NAMED',true);
  if (d->>'eligible')::boolean is distinct from true then raise exception using errcode='PT409',message='ineligible'; end if;
  select p.grid_minutes into grid from reserve_internal.operator_booking_policies p
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    join reserve_internal.operator_booking_gates g using(tenant_id)
    where p.tenant_id=target and p.staff_id=practitioner and l.location_id=location and s.service_id=service
    and not(p.external_busy_required or l.capacity_required or l.hours_required or s.resources_required);
  if grid is null or d#>>'{booking_window,earliest}' is null or d#>>'{booking_window,latest}' is null then
    raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  starts:=reserve_internal.named_grid_starts(target,practitioner,on_date,d->>'timezone',grid,d,null,null);
  return jsonb_build_object('starts',starts,'timezone',d->>'timezone','date',on_date,'form',form);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create or replace function reserve_internal.review_booking(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,capture jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare a reserve_internal.booking_assignment; label text; business_zone text; form jsonb; proof text; issued bigint:=floor(extract(epoch from reserve_internal.operator_commit_time()));
begin
  if capture is null then label:=reserve_internal.creation_subject(target,customer,service,location);
  else
    label:=reserve_internal.creation_customer_label(target,customer);
    form:=reserve_internal.creation_requirements(target,customer,service,location);
    perform reserve_internal.check_capture(form,capture);
  end if;
  if start_ms is null or start_ms%60000<>0 or start_ms not between 0 and 253402127999999 then
    raise exception using errcode='PT400',message='invalid_input'; end if;
  a:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,'WORKSPACE_NAMED',practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  proof:=reserve_internal.creation_stamp(target,customer,label,a,business_zone,issued);
  if capture is not null then proof:=reserve_internal.assisted_stamp(target,customer,service,location,practitioner,start_ms,capture,proof); end if;
  return jsonb_build_object('customer_name',label,'service_name',a.service_name,'location_name',a.location_name,'staff_name',a.staff_name,
    'business_timezone',business_zone,'location_timezone',a.location_timezone,'practitioner_timezone',a.practitioner_timezone,
    'duration_minutes',a.duration_minutes,'buffer_before_minutes',a.buffer_before_minutes,'buffer_after_minutes',a.buffer_after_minutes,
    'notice_minutes',a.notice_minutes,'horizon_days',a.horizon_days,'grid_minutes',a.grid_minutes,
    'start_ms',start_ms,'review',proof);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create or replace function reserve_internal.write_reviewed_booking(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid, review text, receipt_only boolean,capture jsonb) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; assignment reserve_internal.booking_assignment;
  result jsonb; generation_at_commit bigint; issued bigint; now_seconds bigint; label text; business_zone text; answers jsonb; form jsonb; item jsonb; val jsonb; expected_review text;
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
  -- Shared with all relevant catalogue/schedule writers. A changed fence after snapshot
  -- acquisition yields 40001. Only successful new requests retain this update.
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target returning generation into generation_at_commit;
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
end $$;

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
end $$;

revoke reserve_schedule_executor,reserve_booking_executor,reserve_lifecycle_executor from postgres;
-- Edition of the declared capacity requirements. The existing M4 tables
-- remain the operational authority for each subject.
create role reserve_practice_manager nologin noinherit nobypassrls;
grant reserve_practice_manager to postgres;
grant usage on schema reserve,reserve_internal to reserve_practice_manager;
grant create on schema reserve_internal to reserve_practice_manager;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.tenant_access_enabled(uuid),
 reserve_internal.has_capability(uuid,text),reserve_internal.current_membership_id(uuid),
 reserve_internal.can_manage_capture(uuid) to reserve_practice_manager;
grant select(id,status) on reserve.tenants to reserve_practice_manager;
create policy practice_active on reserve.tenants for select to reserve_practice_manager using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));

create table reserve_internal.practice_configuration_changes (
 tenant_id uuid references reserve.tenants(id), revision integer not null check(revision>0),
 operation_id uuid not null, actor_user_id uuid not null, membership_id uuid not null references reserve.memberships(id),
 changed_at timestamptz not null default statement_timestamp(), decision jsonb not null,
 primary key(tenant_id,revision),unique(tenant_id,actor_user_id,operation_id),
 foreign key(tenant_id,actor_user_id) references reserve.memberships(tenant_id,user_id)
);
alter table reserve_internal.practice_configuration_changes enable row level security;
create trigger practice_history_immutable before update or delete or truncate on reserve_internal.practice_configuration_changes
 for each statement execute function reserve_internal.reject_mutation();

create function reserve_internal.practice_manager(t uuid) returns boolean
language sql stable security invoker set search_path='' as $$
 select reserve_internal.can_manage_capture(t) and reserve_internal.has_capability(t,'availability.manage_all')
$$;
revoke all on function reserve_internal.practice_manager(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.practice_manager(uuid) to reserve_practice_manager;

grant select,insert on reserve_internal.practice_configuration_changes to reserve_practice_manager;
create policy practice_history_read on reserve_internal.practice_configuration_changes for select to reserve_practice_manager using(reserve_internal.practice_manager(tenant_id));
create policy practice_history_write on reserve_internal.practice_configuration_changes for insert to reserve_practice_manager
 with check(reserve_internal.practice_manager(tenant_id) and actor_user_id=reserve_internal.schedule_actor() and membership_id=reserve_internal.current_membership_id(tenant_id));

grant select(tenant_id),insert(tenant_id) on reserve_internal.operator_booking_gates to reserve_practice_manager;
create policy practice_gate_read on reserve_internal.operator_booking_gates for select to reserve_practice_manager using(reserve_internal.practice_manager(tenant_id));
create policy practice_gate_init on reserve_internal.operator_booking_gates for insert to reserve_practice_manager with check(reserve_internal.practice_manager(tenant_id));

grant select,insert,update(grid_minutes,external_busy_required) on reserve_internal.operator_booking_policies to reserve_practice_manager;
grant select,insert,update(hours_required,capacity_required) on reserve_internal.operator_booking_locations to reserve_practice_manager;
grant select,insert,update(resources_required,attendance_required) on reserve_internal.operator_booking_services to reserve_practice_manager;
do $policies$
declare rel text;
begin
 foreach rel in array array['operator_booking_policies','operator_booking_locations','operator_booking_services'] loop
  execute format('create policy practice_manager_access on reserve_internal.%I to reserve_practice_manager using (reserve_internal.practice_manager(tenant_id)) with check (reserve_internal.practice_manager(tenant_id))',rel);
 end loop;
end $policies$;

create function reserve_internal.practice_sources(target uuid, practitioner uuid, site uuid, service uuid,
 expected integer, operation_id uuid, requirements jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); current_rev integer; prior record; proposed jsonb; grid integer;
begin
 if reserve_internal.practice_manager(target) is not true then raise insufficient_privilege; end if;
 if num_nonnulls(practitioner,site,service)<>3 then raise exception using errcode='PT400',message='invalid_input'; end if;
 if requirements is null then
  if num_nonnulls(expected,operation_id)>0 then raise exception using errcode='PT400',message='invalid_input'; end if;
  return jsonb_build_object('revision',(select coalesce(max(revision),0) from reserve_internal.practice_configuration_changes where tenant_id=target),
   'grid',(select grid_minutes from reserve_internal.operator_booking_policies where tenant_id=target and staff_id=practitioner),
   'external',(select external_busy_required from reserve_internal.operator_booking_policies where tenant_id=target and staff_id=practitioner),
   'hours',(select hours_required from reserve_internal.operator_booking_locations where tenant_id=target and location_id=site),
   'capacity',(select capacity_required from reserve_internal.operator_booking_locations where tenant_id=target and location_id=site),
   'attendance',coalesce((select attendance_required from reserve_internal.operator_booking_services where tenant_id=target and location_id=site and service_id=service),false),
   'resources',(select resources_required from reserve_internal.operator_booking_services where tenant_id=target and location_id=site and service_id=service));
 end if;
 if operation_id is null or expected is null or expected<0 or jsonb_typeof(requirements)<>'object'
  or not requirements ?& array['grid','external','hours','capacity','resources','attendance']
  or requirements-array['grid','external','hours','capacity','resources','attendance']<>'{}'::jsonb
  or jsonb_typeof(requirements->'grid')<>'number' or (requirements->>'grid') !~ '^[1-9][0-9]{0,3}$'
  or exists(select from jsonb_each(requirements-'grid') x where jsonb_typeof(x.value)<>'boolean')
 then raise exception using errcode='PT400',message='invalid_input'; end if;
 grid:=(requirements->>'grid')::integer;
 if grid>1440 then raise exception using errcode='PT400',message='invalid_input'; end if;
 proposed:=jsonb_build_array(practitioner,site,service,expected,requirements);
 perform pg_advisory_xact_lock(hashtextextended(target::text,623));
 select c.revision,c.decision into prior from reserve_internal.practice_configuration_changes c
  where c.tenant_id=target and c.actor_user_id=actor and c.operation_id=practice_sources.operation_id;
 if found then
  if prior.decision<>proposed then raise exception using errcode='PT409',message='key_conflict'; end if;
  return jsonb_build_object('revision',prior.revision,'operation_id',operation_id);
 end if;
 select coalesce(max(revision),0) into current_rev from reserve_internal.practice_configuration_changes where tenant_id=target;
 if current_rev<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
 insert into reserve_internal.operator_booking_gates(tenant_id) values(target) on conflict do nothing;
 insert into reserve_internal.operator_booking_locations(tenant_id,location_id,hours_required,capacity_required)
 values(target,site,(requirements->>'hours')::boolean,(requirements->>'capacity')::boolean)
 on conflict(tenant_id,location_id) do update set hours_required=excluded.hours_required,capacity_required=excluded.capacity_required;
 insert into reserve_internal.operator_booking_services(tenant_id,location_id,service_id,resources_required,attendance_required)
 values(target,site,service,(requirements->>'resources')::boolean,(requirements->>'attendance')::boolean)
 on conflict(tenant_id,location_id,service_id) do update set resources_required=excluded.resources_required,attendance_required=excluded.attendance_required;
 insert into reserve_internal.operator_booking_policies(tenant_id,staff_id,grid_minutes,external_busy_required)
 values(target,practitioner,grid,(requirements->>'external')::boolean)
 on conflict(tenant_id,staff_id) do update set grid_minutes=excluded.grid_minutes,external_busy_required=excluded.external_busy_required;
 insert into reserve_internal.practice_configuration_changes(tenant_id,revision,operation_id,actor_user_id,membership_id,decision)
 values(target,expected+1,operation_id,actor,reserve_internal.current_membership_id(target),proposed);
 return jsonb_build_object('revision',expected+1,'operation_id',operation_id);
end $$;
alter function reserve_internal.practice_sources(uuid,uuid,uuid,uuid,integer,uuid,jsonb) owner to reserve_practice_manager;
create function public.reserve_practice_sources(target uuid,practitioner uuid,site uuid,service uuid,expected integer,operation_id uuid,requirements jsonb)
returns jsonb language sql volatile security invoker set search_path='' as $$
 select reserve_internal.practice_sources($1,$2,$3,$4,$5,$6,$7)
$$;
revoke all on function public.reserve_practice_sources(uuid,uuid,uuid,uuid,integer,uuid,jsonb),
 reserve_internal.practice_sources(uuid,uuid,uuid,uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.reserve_practice_sources(uuid,uuid,uuid,uuid,integer,uuid,jsonb),
 reserve_internal.practice_sources(uuid,uuid,uuid,uuid,integer,uuid,jsonb) to authenticated;
revoke create on schema reserve_internal from reserve_practice_manager;
revoke reserve_practice_manager from postgres;

-- A manager hands the intended recipient a one-use code through the practice's
-- existing private channel. Acceptance requires the matching confirmed Account
-- mailbox, current Reserve consent and the inviter's continuing authority.
create role reserve_team_executor nologin noinherit nobypassrls;
grant reserve_team_executor to postgres;
grant usage on schema reserve,reserve_internal,extensions to reserve_team_executor;
grant create on schema reserve_internal to reserve_team_executor;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
 reserve_internal.has_capability(uuid,text),reserve_internal.tenant_access_enabled(uuid) to reserve_team_executor;
grant select(id,status) on reserve.tenants to reserve_team_executor;
create policy team_active_tenant on reserve.tenants for select to reserve_team_executor using(status='ACTIVE');
grant select,insert on reserve.users to reserve_team_executor;
create policy team_user_read on reserve.users for select to reserve_team_executor using(id=reserve_internal.schedule_actor());
create policy team_user_add on reserve.users for insert to reserve_team_executor with check(id=reserve_internal.schedule_actor());
grant select,insert,update(status) on reserve.memberships to reserve_team_executor;
grant select,insert on reserve.membership_roles to reserve_team_executor;
grant select on reserve.roles to reserve_team_executor;
-- Integrity triggers read the owner and the sealed role set even when the
-- accepting recipient has no pre-existing membership. Only these closed
-- entry points can invoke the NOLOGIN role.
create policy team_member_read on reserve.memberships for select to reserve_team_executor using(true);
create policy team_member_add on reserve.memberships for insert to reserve_team_executor with check(user_id=reserve_internal.schedule_actor() and status='ACTIVE');
create policy team_member_withdraw on reserve.memberships for update to reserve_team_executor
 using(reserve_internal.has_capability(tenant_id,'members.manage') and user_id<>reserve_internal.schedule_actor()) with check(status='REVOKED' and reserve_internal.has_capability(tenant_id,'members.manage') and user_id<>reserve_internal.schedule_actor());
-- The canonical audit trigger locks the accepting actor's membership FOR KEY SHARE.
create policy team_member_receipt_lock on reserve.memberships for update to reserve_team_executor using(user_id=reserve_internal.schedule_actor()) with check(false);
create policy team_role_read on reserve.roles for select to reserve_team_executor using(true);
create policy team_assignment_read on reserve.membership_roles for select to reserve_team_executor using(true);
create policy team_assignment_add on reserve.membership_roles for insert to reserve_team_executor
 with check(role_id in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004'));
grant select,insert,update(accepted_at,accepted_user_id,accepted_membership_id,revoked_at,revoked_by_membership_id,revocation_reason)
 on reserve_internal.invitations to reserve_team_executor;
grant select,insert on reserve_internal.invitation_roles to reserve_team_executor;
create policy team_inv_read on reserve_internal.invitations for select to reserve_team_executor using(true);
create policy team_inv_issue on reserve_internal.invitations for insert to reserve_team_executor
 with check(inviter_user_id=reserve_internal.schedule_actor() and reserve_internal.has_capability(tenant_id,'members.invite'));
create policy team_inv_update on reserve_internal.invitations for update to reserve_team_executor using(true)
 with check(accepted_user_id=reserve_internal.schedule_actor() or reserve_internal.has_capability(tenant_id,'members.manage'));
create policy team_ir_read on reserve_internal.invitation_roles for select to reserve_team_executor using(true);
create policy team_ir_insert on reserve_internal.invitation_roles for insert to reserve_team_executor
 with check(role_id in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004'));
grant insert on reserve.audit_events to reserve_team_executor;
create policy team_audit on reserve.audit_events for insert to reserve_team_executor
 with check(actor_user_id=reserve_internal.schedule_actor() and actor_type='USER');

create function reserve_internal.team_account_email() returns text language sql stable security definer set search_path='' as $$
 select lower(email) from auth.users where id=reserve_internal.schedule_actor() and email_confirmed_at is not null
$$;
revoke all on function reserve_internal.team_account_email() from public,anon,authenticated,service_role;
grant execute on function reserve_internal.team_account_email() to reserve_team_executor;

create function reserve_internal.team_manager(t uuid) returns boolean language sql stable security invoker set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and exists(select from reserve.tenants where id=t and status='ACTIVE')
 and reserve_internal.has_capability(t,'tenant.read') and reserve_internal.has_capability(t,'members.read')
 and reserve_internal.has_capability(t,'members.manage') and exists(select from reserve.membership_roles mr join reserve.roles r on r.id=mr.role_id
 where mr.membership_id=reserve_internal.current_membership_id(t) and r.kind='SYSTEM' and r.code in ('owner','admin'))
$$;
revoke all on function reserve_internal.team_manager(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.team_manager(uuid) to reserve_team_executor;

create function reserve_internal.practice_team(target uuid, action text, member uuid, email text, role_code text, code text, request_key uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); acting uuid; inv reserve_internal.invitations; rid uuid; mid uuid; verifier bytea;
begin
 if actor is null then raise insufficient_privilege; end if;
 if action='accept' then
  if code is null or code !~ '^[a-f0-9]{64}$' then raise insufficient_privilege; end if;
  select * into inv from reserve_internal.invitations i where i.token_verifier=extensions.digest(code,'sha256') for update;
  if not found or inv.target_email is distinct from reserve_internal.team_account_email() or inv.revoked_at is not null then raise insufficient_privilege; end if;
  if inv.accepted_at is not null then
   if inv.accepted_user_id<>actor or reserve_internal.current_membership_id(inv.tenant_id) is distinct from inv.accepted_membership_id then raise insufficient_privilege; end if;
   return jsonb_build_object('tenant_id',inv.tenant_id);
  end if;
  if inv.expires_at<=clock_timestamp() or not exists(select from reserve.tenants where id=inv.tenant_id and status='ACTIVE')
   or not exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id join reserve.roles r on r.id=mr.role_id
    where m.id=inv.inviter_membership_id and m.tenant_id=inv.tenant_id and m.status='ACTIVE' and r.kind='SYSTEM' and r.code in ('owner','admin'))
   or exists(select from reserve.memberships where tenant_id=inv.tenant_id and user_id=actor) then raise insufficient_privilege; end if;
  select ir.role_id into strict rid from reserve_internal.invitation_roles ir where ir.invitation_id=inv.id;
  insert into reserve.users(id) values(actor) on conflict do nothing;
  insert into reserve.memberships(tenant_id,user_id,status) values(inv.tenant_id,actor,'ACTIVE') returning id into mid;
  insert into reserve.membership_roles(membership_id,role_id) values(mid,rid);
  update reserve_internal.invitations set accepted_at=clock_timestamp(),accepted_user_id=actor,accepted_membership_id=mid where id=inv.id;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(inv.tenant_id,'invitation.accepted','USER',actor,mid,'invitation',inv.id,inv.request_key),
   (inv.tenant_id,'membership.activated','USER',actor,mid,'membership',mid,inv.request_key),
   (inv.tenant_id,'role.assigned','USER',actor,mid,'membership',mid,inv.request_key);
  set constraints all immediate;
  return jsonb_build_object('tenant_id',inv.tenant_id);
 end if;
 if reserve_internal.team_manager(target) is not true then raise insufficient_privilege; end if;
 acting:=reserve_internal.current_membership_id(target);
 if action='list' then
  return jsonb_build_object('members',(select coalesce(jsonb_agg(jsonb_build_object('member',m.id,'user',m.user_id,'status',m.status,'role',r.code,
   'email',(select i.target_email from reserve_internal.invitations i where i.accepted_membership_id=m.id limit 1)) order by r.code,m.id),'[]')
   from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id join reserve.roles r on r.id=mr.role_id
   where m.tenant_id=target and r.kind='SYSTEM'),
   'pending',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'email',target_email,'expires',expires_at) order by created_at),'[]')
    from reserve_internal.invitations where tenant_id=target and accepted_at is null and revoked_at is null));
 end if;
 if request_key is null then raise exception using errcode='PT400',message='invalid_input'; end if;
 if action='invite' then
  if not reserve_internal.has_capability(target,'members.invite') or role_code is null or role_code not in ('reception','staff')
   or email is null or length(email)>254 or code is null or code !~ '^[a-f0-9]{64}$' then raise insufficient_privilege; end if;
  select id into strict rid from reserve.roles where kind='SYSTEM' and roles.code=role_code;
  verifier:=extensions.digest(code,'sha256');
  select * into inv from reserve_internal.invitations i where tenant_id=target and i.request_key=practice_team.request_key;
  if found then
   if inv.inviter_user_id=actor and inv.target_email=lower(trim(email)) and inv.token_verifier=verifier
    and exists(select from reserve_internal.invitation_roles where invitation_id=inv.id and role_id=rid) then return jsonb_build_object('id',inv.id); end if;
   raise exception using errcode='PT409',message='key_conflict';
  end if;
  insert into reserve_internal.invitations(tenant_id,target_email,inviter_user_id,inviter_membership_id,expires_at,request_key,request_fingerprint,token_verifier)
   values(target,lower(trim(email)),actor,acting,now()+interval '168 hours',request_key,extensions.digest(jsonb_build_array(target,lower(trim(email)),rid)::text,'sha256'),verifier)
   returning id into inv.id;
  insert into reserve_internal.invitation_roles(invitation_id,role_id) values(inv.id,rid);
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'invitation.created','USER',actor,acting,'invitation',inv.id,request_key);
  set constraints all immediate;
  return jsonb_build_object('id',inv.id);
 elsif action='withdraw-invite' then
  update reserve_internal.invitations set revoked_at=clock_timestamp(),revoked_by_membership_id=acting,revocation_reason='CANCELLED'
   where id=member and tenant_id=target and accepted_at is null and revoked_at is null;
  if not found then raise exception using errcode='PT409',message='stale_invitation'; end if;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'invitation.revoked','USER',actor,acting,'invitation',member,request_key);
 elsif action='withdraw-member' then
  update reserve.memberships m set status='REVOKED' where m.id=member and m.tenant_id=target and m.user_id<>actor and m.status='ACTIVE'
   and not exists(select from reserve.membership_roles mr join reserve.roles r on r.id=mr.role_id where mr.membership_id=m.id and (r.kind<>'SYSTEM' or r.code not in ('staff','reception')));
  if not found then raise exception using errcode='PT409',message='member_unavailable'; end if;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'membership.revoked','USER',actor,acting,'membership',member,request_key);
 else raise exception using errcode='PT400',message='invalid_input'; end if;
 set constraints all immediate;
 return jsonb_build_object('id',member);
end $$;
alter function reserve_internal.practice_team(uuid,text,uuid,text,text,text,uuid) owner to reserve_team_executor;
create function public.reserve_practice_team(target uuid,action text,member uuid,email text,role_code text,code text,request_key uuid)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
 select reserve_internal.practice_team($1,$2,$3,$4,$5,$6,$7)
$$;
revoke all on function reserve_internal.practice_team(uuid,text,uuid,text,text,text,uuid),public.reserve_practice_team(uuid,text,uuid,text,text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.practice_team(uuid,text,uuid,text,text,text,uuid),public.reserve_practice_team(uuid,text,uuid,text,text,text,uuid) to authenticated;
revoke create on schema reserve_internal from reserve_team_executor;
revoke reserve_team_executor from postgres;

-- A manager may author reviewed wording for an internal Service only. Existing
-- evidence continues to reference immutable revisions. Contact format is tenant-wide.
grant reserve_practice_manager to postgres;
grant create on schema reserve_internal to reserve_practice_manager;
grant select(tenant_id,id,status,online_bookable,public_visible) on reserve_internal.services to reserve_practice_manager;
create policy practice_internal_services on reserve_internal.services for select to reserve_practice_manager
 using(reserve_internal.practice_manager(tenant_id));
grant select,insert on reserve_internal.booking_form_settings,reserve_internal.booking_form_revisions,reserve_internal.booking_form_items to reserve_practice_manager;
grant update(archived,published_revision) on reserve_internal.booking_form_items to reserve_practice_manager;
grant select(generation),update(generation) on reserve_internal.operator_booking_gates to reserve_practice_manager;
create policy practice_form_fence on reserve_internal.operator_booking_gates for update to reserve_practice_manager
 using(reserve_internal.practice_manager(tenant_id)) with check(reserve_internal.practice_manager(tenant_id));
do $policies$
declare rel text;
begin
 foreach rel in array array['booking_form_settings','booking_form_revisions','booking_form_items'] loop
  execute format('create policy practice_form_access on reserve_internal.%I to reserve_practice_manager using(reserve_internal.practice_manager(tenant_id)) with check(reserve_internal.practice_manager(tenant_id))',rel);
 end loop;
end $policies$;

create function reserve_internal.practice_form(target uuid,service uuid,item uuid,expected integer,operation_id uuid,definition jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); prior record; proposed jsonb; current_rev integer; version integer;
 family_name text; item_kind text; destination text; archived boolean; item_id uuid; term text;
begin
 if not reserve_internal.practice_manager(target) or not reserve_internal.has_capability(target,'services.manage') then raise insufficient_privilege; end if;
 if not exists(select from reserve_internal.services s where s.tenant_id=target and s.id=service and s.status='ACTIVE' and not s.online_bookable and not s.public_visible) then
  raise exception using errcode='PT409',message='internal_service_required'; end if;
 select destination_kind into destination from reserve_internal.booking_form_settings where tenant_id=target;
 if definition is null then
  return jsonb_build_object('revision',(select coalesce(max(revision),0) from reserve_internal.practice_configuration_changes where tenant_id=target),'destination',destination,
   'items',(select coalesce(jsonb_agg(jsonb_build_object('id',i.id,'kind',r.kind,'wording',r.wording,'required',r.required) order by i.id),'[]')
    from reserve_internal.booking_form_items i join reserve_internal.booking_form_revisions r on (r.tenant_id,r.item_id,r.revision)=(i.tenant_id,i.id,i.published_revision)
    where i.tenant_id=target and r.service_id=service and r.location_id is null and not i.archived and i.customer_visible and r.rules='{}' and r.kind in ('short_text','booking_terms','privacy_notice','cancellation')));
 end if;
 if expected is null or expected<0 or operation_id is null or jsonb_typeof(definition)<>'object'
  or not definition ?& array['kind','wording','required','archive','destination']
  or definition-array['kind','wording','required','archive','destination']<>'{}' or jsonb_typeof(definition->'required')<>'boolean'
  or jsonb_typeof(definition->'archive')<>'boolean' or jsonb_typeof(definition->'wording')<>'string'
  or coalesce(definition->>'kind','') not in ('short_text','booking_terms','privacy_notice','cancellation')
  or coalesce(definition->>'destination','') not in ('email','telephone') or length(trim(definition->>'wording')) not between 1 and 1200 then
  raise exception using errcode='PT400',message='invalid_input'; end if;
 proposed:=jsonb_build_array('form',service,item,expected,definition);
 perform pg_advisory_xact_lock(hashtextextended(target::text,623));
 select c.revision,c.decision into prior from reserve_internal.practice_configuration_changes c
 where c.tenant_id=target and c.actor_user_id=actor and c.operation_id=practice_form.operation_id;
 if found then
  if prior.decision<>proposed then raise exception using errcode='PT409',message='key_conflict'; end if;
  return jsonb_build_object('revision',prior.revision);
 end if;
 select coalesce(max(revision),0) into current_rev from reserve_internal.practice_configuration_changes where tenant_id=target;
 if current_rev<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
 update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
 if not found then raise exception using errcode='PT409',message='configuration_required'; end if;
 insert into reserve_internal.booking_form_settings(tenant_id,destination_kind) values(target,definition->>'destination') on conflict do nothing;
 if not exists(select from reserve_internal.booking_form_settings where tenant_id=target and destination_kind=definition->>'destination') then raise exception using errcode='PT409',message='destination_conflict'; end if;
 item_kind:=definition->>'kind'; family_name:=case when item_kind='short_text' then 'question' else 'policy' end;
 archived:=(definition->>'archive')::boolean;term:=trim(definition->>'wording');
 if item is null then
  if archived then raise exception using errcode='PT400',message='invalid_input'; end if;
  insert into reserve_internal.booking_form_items(tenant_id,family,customer_visible) values(target,family_name,true) returning id into item_id;
  version:=1;
 else
  select i.published_revision+1 into version from reserve_internal.booking_form_items i join reserve_internal.booking_form_revisions r
   on (r.tenant_id,r.item_id,r.revision)=(i.tenant_id,i.id,i.published_revision) where i.tenant_id=target and i.id=item and r.service_id=service
   and not i.archived and i.customer_visible and r.location_id is null and r.rules='{}' and r.kind=item_kind;
  if not found then raise exception using errcode='PT409',message='stale_item'; end if;
  item_id:=item;
 end if;
 if archived then update reserve_internal.booking_form_items set archived=true where tenant_id=target and id=item;
 else
  insert into reserve_internal.booking_form_revisions(tenant_id,item_id,family,revision,service_id,kind,wording,required)
   values(target,item_id,family_name,version,service,item_kind,term,(definition->>'required')::boolean);
  update reserve_internal.booking_form_items set published_revision=version where tenant_id=target and id=item_id;
 end if;
 insert into reserve_internal.practice_configuration_changes(tenant_id,revision,operation_id,actor_user_id,membership_id,decision)
 values(target,expected+1,operation_id,actor,reserve_internal.current_membership_id(target),proposed);
 return jsonb_build_object('revision',expected+1);
end $$;
alter function reserve_internal.practice_form(uuid,uuid,uuid,integer,uuid,jsonb) owner to reserve_practice_manager;
create function public.reserve_practice_form(target uuid,service uuid,item uuid,expected integer,operation_id uuid,definition jsonb) returns jsonb
 language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$select reserve_internal.practice_form($1,$2,$3,$4,$5,$6)$$;
revoke all on function public.reserve_practice_form(uuid,uuid,uuid,integer,uuid,jsonb),reserve_internal.practice_form(uuid,uuid,uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.reserve_practice_form(uuid,uuid,uuid,integer,uuid,jsonb),reserve_internal.practice_form(uuid,uuid,uuid,integer,uuid,jsonb) to authenticated;
revoke create on schema reserve_internal from reserve_practice_manager;
revoke reserve_practice_manager from postgres;

notify pgrst,'reload schema';
commit;
