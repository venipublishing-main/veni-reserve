-- Installed only after the guarded disposable catalogue. No PostgREST availability RPC.
begin;
do $$begin
  if current_setting('reserve.local_catalogue_fixture',true) is distinct from 'reserve_m32_local' then
    raise exception 'Expected disposable catalogue installer';
  end if;
end$$;
create role reserve_sample_day_transport login noinherit nobypassrls connection limit 2;
alter role reserve_sample_day_transport set statement_timeout='2400ms';
alter role reserve_sample_day_transport set default_transaction_read_only=on;
grant usage on schema reserve_sample to reserve_sample_day_transport;
grant reserve_sample_catalogue_reader to postgres;
grant select(tenant_id) on reserve_internal.operator_booking_gates to reserve_sample_catalogue_reader;
grant select(tenant_id,location_id,hours_required,capacity_required) on reserve_internal.operator_booking_locations to reserve_sample_catalogue_reader;
grant select(tenant_id,location_id,service_id,resources_required) on reserve_internal.operator_booking_services to reserve_sample_catalogue_reader;
grant select(tenant_id,staff_id,grid_minutes,external_busy_required) on reserve_internal.operator_booking_policies to reserve_sample_catalogue_reader;
grant select(tenant_id,staff_id,revision,week,timezone) on reserve_internal.practitioner_schedule_revisions to reserve_sample_catalogue_reader;
grant select(tenant_id,staff_id,location_id,exception_id,revision,effect,blocked,opens,closes,timezone,local_date,cancelled)
  on reserve_internal.availability_exception_revisions to reserve_sample_catalogue_reader;
grant select(tenant_id,staff_id,status,occupied) on reserve_internal.appointments to reserve_sample_catalogue_reader;
grant select(min_notice_minutes,max_advance_days,buffer_before_minutes,buffer_after_minutes) on reserve_internal.services to reserve_sample_catalogue_reader;
grant select(min_notice_minutes,max_advance_days) on reserve_internal.tenant_business_settings to reserve_sample_catalogue_reader;
grant select(buffer_before_override_minutes,buffer_after_override_minutes) on reserve_internal.eligibility_links to reserve_sample_catalogue_reader;
grant execute on function reserve_internal.booking_evaluation_time(),reserve_internal.booking_window(timestamptz,text,integer,integer),
  reserve_internal.booking_minute_reason(jsonb,bigint,integer),reserve_internal.unique_booking_instant(timestamp,text),
  reserve_internal.wall_instants(timestamp,text),reserve_internal.exception_window(date,text,integer,integer),
  reserve_internal.consumes_capacity(reserve_internal.appointment_status) to reserve_sample_catalogue_reader;
do $$declare subject text;
begin
  foreach subject in array array['operator_booking_gates','operator_booking_locations','operator_booking_services',
    'operator_booking_policies','practitioner_schedule_revisions','availability_exception_revisions','appointments'] loop
    execute format('create policy sample_day_read on reserve_internal.%I for select to reserve_sample_catalogue_reader
      using(exists(select from reserve_sample.publication pub where pub.tenant_id=%I.tenant_id))',subject,subject);
  end loop;
end$$;

-- One MVCC snapshot of latest exception revisions, including grants created in another zone.
create function reserve_sample.exceptions(business uuid,person uuid,venue uuid,day date,zone text)
returns jsonb language sql stable security invoker set search_path='' as $$
  with current_items as (
    select e.effect,jsonb_build_object('start',extract(epoch from lower(e.blocked))*1000,
      'end',extract(epoch from upper(e.blocked))*1000,'opens',coalesce(e.opens,0),'closes',coalesce(e.closes,1440),
      'local_date',e.local_date,'timezone',e.timezone) item
    from reserve_internal.availability_exception_revisions e
    where e.tenant_id=business and (e.staff_id=person or e.location_id=venue)
      and e.blocked && reserve_internal.exception_window(day,zone,null,null) and not e.cancelled
      and not exists(select from reserve_internal.availability_exception_revisions n
        where n.tenant_id=e.tenant_id and n.exception_id=e.exception_id and n.revision>e.revision)
    limit 33
  )
  select case when count(*)<=32 then jsonb_build_object(
    'exclusions',coalesce(jsonb_agg(item) filter(where effect='unavailable'),'[]'),
    'extra_periods',coalesce(jsonb_agg(item) filter(where effect='extra'),'[]')) end from current_items
$$;
revoke all on function reserve_sample.exceptions(uuid,uuid,uuid,date,text) from public,anon,authenticated,service_role;
grant execute on function reserve_sample.exceptions(uuid,uuid,uuid,date,text) to reserve_sample_catalogue_reader;

create function reserve_sample.available_day(slug text,version uuid,service uuid,location uuid,staff uuid,automatic boolean,on_date date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  catalogue jsonb; business uuid; zone text; day_start timestamptz; day_end timestamptz; policy jsonb;
  person record; local_day date; d jsonb; exception_set jsonb; proposed bigint; starts bigint[]:='{}';
  roster_size integer:=0; complete_people integer:=0; work integer:=0;
begin
  if on_date is null or on_date not between date '2000-01-01' and date '2100-12-31'
    or version is null or service is null or location is null or automatic is null or automatic=(staff is not null) then return null; end if;
  catalogue:=reserve_sample.catalogue(slug,version,service,location,staff,automatic);
  if catalogue is null then return null; end if;
  select p.tenant_id into strict business from reserve_sample.publication p where p.version=available_day.version and p.slug=available_day.slug;
  if not exists(select from reserve_internal.operator_booking_gates g
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    where g.tenant_id=business and l.location_id=location and s.service_id=service
    and not l.hours_required and not l.capacity_required and not s.resources_required) then return null; end if;
  select v->>'timezone' into strict zone from jsonb_array_elements(catalogue->'locations') v where (v->>'id')::uuid=location;
  day_start:=reserve_internal.unique_booking_instant(on_date::timestamp,zone);
  day_end:=reserve_internal.unique_booking_instant((on_date+1)::timestamp,zone);
  if day_start is null or day_end is null or day_end<=day_start or day_end-day_start>interval '26 hours' then return null; end if;
  select reserve_internal.booking_window(reserve_internal.booking_evaluation_time(),zone,
    coalesce(s.min_notice_minutes,b.min_notice_minutes),coalesce(s.max_advance_days,b.max_advance_days)) into policy
    from reserve_internal.services s join reserve_internal.tenant_business_settings b using(tenant_id)
    where s.tenant_id=business and s.id=service;
  if policy->>'earliest' is null or policy->>'latest' is null then return null; end if;

  if automatic and exists(select from reserve_sample.roster(business,service,location) r where r.no_preference_eligible offset 20 limit 1) then return null; end if;
  for person in select r.id,op.grid_minutes,op.external_busy_required,coalesce(sch.timezone,b.timezone) staff_zone,
    coalesce(sch.week,'[[],[],[],[],[],[],[]]'::jsonb) week,
    coalesce(ss.duration_override_minutes,s.duration_minutes) duration,
    coalesce(ss.buffer_before_override_minutes,s.buffer_before_minutes) pre,
    coalesce(ss.buffer_after_override_minutes,s.buffer_after_minutes) post
    from reserve_sample.roster(business,service,location) r
    join reserve_internal.services s on s.tenant_id=business and s.id=service
    join reserve_internal.tenant_business_settings b on b.tenant_id=business
    join reserve_internal.eligibility_links ss on ss.tenant_id=business and ss.kind='STAFF_SERVICE' and ss.enabled and ss.staff_id=r.id and ss.service_id=s.id
    left join reserve_internal.operator_booking_policies op on op.tenant_id=business and op.staff_id=r.id
    left join lateral(select h.week,h.timezone from reserve_internal.practitioner_schedule_revisions h
      where h.tenant_id=business and h.staff_id=r.id order by h.revision desc limit 1) sch on true
    where (automatic and r.no_preference_eligible) or (r.id=staff and r.public_visible and r.public_display_name is not null)
  loop
    roster_size:=roster_size+1;
    if roster_size>20 then return null; end if;
    if person.external_busy_required is distinct from false or person.grid_minutes is null then continue; end if;
    complete_people:=complete_people+1;
    if day_end<=to_timestamp((policy->>'earliest')::numeric/1000) or day_start>to_timestamp((policy->>'latest')::numeric/1000) then continue; end if;
    for local_day in select distinct (tick at time zone person.staff_zone)::date
      from generate_series(day_start,day_end-interval '1 minute',interval '1 minute') tick
    loop
      exception_set:=reserve_sample.exceptions(business,person.id,location,local_day,person.staff_zone);
      if exception_set is null then return null; end if;
      d:=exception_set||jsonb_build_object('date',local_day,'timezone',person.staff_zone,'eligible',true,
        'periods',person.week->(extract(dow from local_day)::int),'duration_minutes',person.duration,
        'buffer_before_minutes',person.pre,'buffer_after_minutes',person.post,'booking_window',policy);
      -- Enumerate only actual anchors. M4 makes the full minute decision, including DST, coverage and buffers.
      for proposed in
        with anchors as (
          select local_day as day,person.staff_zone as tz,p from jsonb_array_elements(d->'periods') p
          union all select (p->>'local_date')::date,p->>'timezone',p from jsonb_array_elements(d->'extra_periods') p
        ), ticks as (
          select (a.day+n*interval '1 minute') at time zone a.tz as stamp from anchors a
            cross join lateral generate_series((p->>'opens')::int,(p->>'closes')::int-1,person.grid_minutes) n
        ) select distinct (extract(epoch from stamp)*1000)::bigint from ticks
          where stamp>=day_start and stamp<day_end
          and stamp between to_timestamp((policy->>'earliest')::numeric/1000) and to_timestamp((policy->>'latest')::numeric/1000) and (stamp at time zone person.staff_zone)::date=local_day
      loop
        work:=work+1;
        if work>1200 then return null; end if;
        if proposed=any(starts) then continue; end if;
        if reserve_internal.booking_minute_reason(d,proposed,person.grid_minutes) is null and not exists(
          select from reserve_internal.appointments a where a.tenant_id=business and a.staff_id=person.id
            and reserve_internal.consumes_capacity(a.status) and a.occupied && int8range(
              proposed-person.pre*60000::bigint,proposed+(person.duration+person.post)*60000::bigint,'[)')) then
          starts:=array_append(starts,proposed);
          if cardinality(starts)>256 then return null; end if;
        end if;
      end loop;
    end loop;
  end loop;
  if complete_people=0 or (complete_people<roster_size and cardinality(starts)=0) or reserve_sample.catalogue(slug,version,service,location,staff,automatic) is null then return null; end if;
  return jsonb_build_object('generation',version,'selection',catalogue->'selection','date',on_date,
    'timezone',zone,'locale',catalogue#>>'{business,locale}','starts',array(select unnest(starts) order by 1));
end$$;
grant create on schema reserve_sample to reserve_sample_catalogue_reader;
alter function reserve_sample.available_day(text,uuid,uuid,uuid,uuid,boolean,date) owner to reserve_sample_catalogue_reader;
revoke create on schema reserve_sample from reserve_sample_catalogue_reader;
revoke all on function reserve_sample.available_day(text,uuid,uuid,uuid,uuid,boolean,date) from public,anon,authenticated,service_role;
grant execute on function reserve_sample.available_day(text,uuid,uuid,uuid,uuid,boolean,date) to reserve_sample_day_transport;
revoke reserve_sample_catalogue_reader from postgres;
commit;
