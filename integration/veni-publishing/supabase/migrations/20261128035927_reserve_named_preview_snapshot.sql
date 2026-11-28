-- Website-owned forward candidate after version 45.
begin;
grant reserve_lifecycle_executor to postgres;

-- Both callers supply a service day obtained inside their own authorized operation.
-- This invoker reads labels and commercial terms under the caller's existing RLS.
create function reserve_internal.booking_assignment_snapshot(target uuid, service uuid, location uuid,
  person uuid, start_ms bigint, d jsonb, site_zone text, grid integer)
returns reserve_internal.booking_assignment language plpgsql stable security invoker set search_path='' as $$
declare snap record;
begin
  select s.name as service_name, coalesce(p.public_display_name,p.name) as staff_name,l.name as location_name,
    coalesce(e.price_override_minor_units,s.price_minor_units) as price,coalesce(s.currency_override,b.default_currency) as currency
    into strict snap from reserve_internal.services s join reserve_internal.staff_members p on p.tenant_id=s.tenant_id and p.id=person
    join reserve_internal.locations l on l.tenant_id=s.tenant_id and l.id=location
    join reserve_internal.tenant_business_settings b on b.tenant_id=s.tenant_id
    join reserve_internal.eligibility_links e on e.tenant_id=s.tenant_id and e.kind='STAFF_SERVICE' and e.enabled and e.staff_id=p.id and e.service_id=s.id
    where s.tenant_id=target and s.id=service;
  return row(person,service,location,start_ms,snap.service_name,snap.staff_name,snap.location_name,d->>'timezone',site_zone,
    snap.price,case when snap.price is not null then snap.currency end,(d->>'duration_minutes')::int,
    (d->>'buffer_before_minutes')::int,(d->>'buffer_after_minutes')::int,
    (d#>>'{booking_window,min_notice_minutes}')::int,(d#>>'{booking_window,max_advance_days}')::int,grid)::reserve_internal.booking_assignment;
end $$;

create function reserve_internal.require_live_booking_window(start_ms bigint, site_zone text, notice integer, horizon integer)
returns void language plpgsql volatile security invoker set search_path='' as $$
declare result jsonb;
begin
  result:=reserve_internal.booking_window(reserve_internal.operator_commit_time(),site_zone,
    notice,horizon);
  if result->>'earliest' is null or result->>'latest' is null then
    raise exception using errcode='PT409',message='policy_unavailable';
  end if;
  if start_ms<(result->>'earliest')::numeric or start_ms>(result->>'latest')::numeric then
    raise exception using errcode='PT409',message='booking_window';
  end if;
end $$;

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

  assignment := reserve_internal.booking_assignment_snapshot(target,service,location,person,start_ms,d,site_zone,policy.grid_minutes);
  perform reserve_internal.require_live_booking_window(start_ms,site_zone,assignment.notice_minutes,assignment.horizon_days);
  return assignment;
end $$;

-- Use one MVCC read snapshot for the authorized day, capacity, labels and terms.
create function reserve_internal.named_preview_projection(target uuid,booking uuid,expected integer,on_date date,destination uuid)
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

create or replace function reserve_internal.named_move_day(target uuid,booking uuid,expected integer,on_date date,destination uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare preview jsonb; proposed jsonb;
begin
  preview := reserve_internal.named_preview_projection(target,booking,expected,on_date,destination);
  proposed := preview->'proposed';
  if preview#>>'{starts,0}' is not null then
    perform reserve_internal.require_live_booking_window((preview#>>'{starts,0}')::bigint,
      proposed->>'location_timezone',(proposed->>'notice_minutes')::integer,(proposed->>'horizon_days')::integer);
  end if;
  return preview;
end $$;

revoke all on function reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer),
  reserve_internal.require_live_booking_window(bigint,text,integer,integer),
  reserve_internal.named_preview_projection(uuid,uuid,integer,date,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer),
  reserve_internal.require_live_booking_window(bigint,text,integer,integer) to reserve_booking_executor,reserve_lifecycle_executor;
grant execute on function reserve_internal.named_preview_projection(uuid,uuid,integer,date,uuid) to reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
commit;
