-- Website adoption candidate, following the accepted 43-version ledger.
begin;
grant reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_lifecycle_executor;
grant select(status,online_bookable,public_visible) on reserve_internal.staff_members to reserve_lifecycle_executor;
grant select(status,online_bookable) on reserve_internal.services to reserve_lifecycle_executor;
grant select(status) on reserve_internal.locations to reserve_lifecycle_executor;
grant select(location_id,online_bookable_override) on reserve_internal.eligibility_links to reserve_lifecycle_executor;

create function reserve_internal.move_practitioners(target uuid,booking uuid,expected integer)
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
      and ss.staff_id=p.id and ss.service_id=a.service_id and ss.enabled and ss.online_bookable_override is not false
    join reserve_internal.eligibility_links sl on sl.tenant_id=p.tenant_id and sl.kind='STAFF_LOCATION'
      and sl.staff_id=p.id and sl.location_id=a.location_id and sl.enabled
    join reserve_internal.eligibility_links vl on vl.tenant_id=p.tenant_id and vl.kind='SERVICE_LOCATION'
      and vl.service_id=a.service_id and vl.location_id=a.location_id and vl.enabled
    join reserve_internal.services s on s.tenant_id=p.tenant_id and s.id=a.service_id and s.status='ACTIVE' and s.online_bookable
    join reserve_internal.locations l on l.tenant_id=p.tenant_id and l.id=a.location_id and l.status='ACTIVE'
  where p.tenant_id=target and p.id<>a.staff_id and p.status='ACTIVE' and p.online_bookable and p.public_visible;
  return jsonb_build_object('current',a.staff_id,'revision',a.revision,'practitioners',choices);
end $$;

create function reserve_internal.named_move_day(target uuid,booking uuid,expected integer,on_date date,destination uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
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
  d := reserve_internal.read_service_day(target,a.service_id,person,a.location_id,day,'NAMED');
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
  with periods as (
    select day as dt, zone as tz, p from jsonb_array_elements(d->'periods') p
    union all
    select (p->>'local_date')::date,p->>'timezone',p from jsonb_array_elements(d->'extra_periods') p
  ), candidates as materialized (
    select distinct (extract(epoch from ((dt + n*interval '1 minute') at time zone tz))*1000)::bigint as ms
    from periods cross join lateral generate_series((p->>'opens')::int,(p->>'closes')::int-1,grid) n
  )
  select coalesce(array_agg(ms order by ms),'{}') into starts from candidates
    where (person<>a.staff_id or ms<>a.start_ms) and reserve_internal.booking_minute_reason(d,ms,grid) is null
    and not exists(select from reserve_internal.appointments busy where busy.tenant_id=target and busy.staff_id=person
      and busy.id<>a.id and reserve_internal.consumes_capacity(busy.status) and busy.occupied && int8range(
        ms-(d->>'buffer_before_minutes')::bigint*60000,
        ms+((d->>'duration_minutes')::bigint+(d->>'buffer_after_minutes')::bigint)*60000,'[)'));
  if cardinality(starts)>0 then
    assignment := reserve_internal.resolve_booking_assignment(target,a.service_id,a.location_id,starts[1],'NAMED',person,a.id);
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

create or replace function reserve_internal.move_scheduled_appointment(target uuid,booking uuid,expected integer,request_key uuid,
  service uuid,location uuid,practitioner uuid,start_ms bigint,review text,receipt_only boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  a reserve_internal.appointments; terms reserve_internal.appointments; moved reserve_internal.appointments; prior jsonb; receipt jsonb;
  day date; zone text; display jsonb; bucket bigint;
begin
  perform reserve_internal.require_move_authority(target);
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(booking,expected,request_key,service,location,practitioner,start_ms,review,receipt_only)<>9
     or expected<1 or start_ms%60000<>0 or start_ms not between 0 and 253402127999999 or review !~ '^[0-9a-f]{64}$' then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  select r.fingerprint into prior from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
    and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='rescheduled' and r.request_key=move_scheduled_appointment.request_key;
  if found then
    if prior<>jsonb_build_array(1,booking,expected,service,location,start_ms,'NAMED'::text,practitioner,review) then
      raise exception using errcode='PT409',message='idempotency_conflict';
    end if;
  elsif receipt_only then return '{"recorded":false}';
  else
    if not (reserve_internal.has_capability(target,'availability.read_all') or reserve_internal.has_capability(target,'availability.manage_all')) then
      raise exception using errcode='PT403',message='unauthorized';
    end if;
    select * into a from reserve_internal.appointments where tenant_id=target and id=booking;
    if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
    if a.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
    if a.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
    if row(a.service_id,a.location_id)<>row(service,location) then raise exception using errcode='PT409',message='assignment_changed'; end if;
    if a.staff_id<>practitioner and not reserve_internal.has_capability(target,'staff.read') then
      raise exception using errcode='PT403',message='unauthorized';
    end if;
    terms := a;
    terms.staff_id := practitioner;
    perform reserve_internal.check_move_terms(terms);
    if a.staff_id=practitioner and a.start_ms=start_ms then raise exception using errcode='PT409',message='no_change'; end if;
  end if;
  -- M4 replays the actor-scoped full fingerprint first, otherwise takes its
  -- tenant fence and locks, re-resolves the assignment and moves the buffered range.
  receipt := reserve_internal.change_appointment(target,booking,expected,request_key,'rescheduled',service,location,start_ms,'NAMED',practitioner,review);
  if prior is null then
    select * into strict moved from reserve_internal.appointments where tenant_id=target and id=booking;
    if row(moved.price_minor_units,moved.currency,moved.duration_minutes,moved.buffer_before_minutes,moved.buffer_after_minutes)
       is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes) then
      raise exception using errcode='PT409',message='terms_changed';
    end if;
    day := (to_timestamp(start_ms/1000.0) at time zone moved.practitioner_timezone)::date;
    select timezone into strict zone from reserve_internal.tenant_business_settings where tenant_id=target;
    display := jsonb_build_array(moved.service_id,moved.location_id,moved.staff_id,reserve_internal.move_display(to_jsonb(moved)));
    bucket := floor(extract(epoch from reserve_internal.booking_evaluation_time())/180);
    if review not in (reserve_internal.move_digest(target,booking,expected,day,zone,display,bucket),
                      reserve_internal.move_digest(target,booking,expected,day,zone,display,bucket-1)) then
      raise exception using errcode='PT409',message='preview_changed';
    end if;
  end if;
  return receipt || jsonb_build_object('start_ms',start_ms,'service',service,'location',location,'practitioner',practitioner,'review',review);
end $$;

create or replace function reserve_internal.appointment_move_day(target uuid,booking uuid,expected integer,on_date date)
returns jsonb language sql volatile security definer set search_path='' as $$
  select reserve_internal.named_move_day(target,booking,expected,on_date,null)
$$;

alter function reserve_internal.named_move_day(uuid,uuid,integer,date,uuid) owner to reserve_lifecycle_executor;
create function public.reserve_named_move_day(target uuid,booking uuid,expected integer,on_date date,destination uuid)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select reserve_internal.named_move_day(target,booking,expected,on_date,destination)
$$;
revoke all on function reserve_internal.named_move_day(uuid,uuid,integer,date,uuid),public.reserve_named_move_day(uuid,uuid,integer,date,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.named_move_day(uuid,uuid,integer,date,uuid),public.reserve_named_move_day(uuid,uuid,integer,date,uuid) to authenticated;

alter function reserve_internal.move_practitioners(uuid,uuid,integer) owner to reserve_lifecycle_executor;
create function public.reserve_move_practitioners(target uuid,booking uuid,expected integer)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select reserve_internal.move_practitioners(target,booking,expected)
$$;
revoke all on function reserve_internal.move_practitioners(uuid,uuid,integer),public.reserve_move_practitioners(uuid,uuid,integer) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.move_practitioners(uuid,uuid,integer),public.reserve_move_practitioners(uuid,uuid,integer) to authenticated;
revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
