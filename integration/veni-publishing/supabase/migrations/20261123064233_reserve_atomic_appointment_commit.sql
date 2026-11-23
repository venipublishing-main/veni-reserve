-- Website ledger candidate after M4.1. Local operator booking must be explicitly provisioned.
begin;
create role reserve_booking_fence_executor nologin noinherit nobypassrls;
create role reserve_booking_executor nologin noinherit nobypassrls;
grant reserve_schedule_executor,reserve_booking_fence_executor to postgres;
grant usage on schema reserve_internal to reserve_booking_fence_executor;
grant usage on schema reserve,reserve_internal to reserve_booking_executor;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
  reserve_internal.has_capability(uuid,text),reserve_internal.tenant_access_enabled(uuid),
  reserve_internal.read_practitioner_schedule(uuid,uuid,date),reserve_internal.read_service_day(uuid,uuid,uuid,uuid,date,text),
  reserve_internal.read_no_preference_day(uuid,uuid,uuid,date),reserve_internal.wall_instants(timestamp,text),
  reserve_internal.booking_evaluation_time(),reserve_internal.booking_window(timestamptz,text,integer,integer),
  reserve_internal.consumes_capacity(reserve_internal.appointment_status) to reserve_booking_executor;
grant select(id,status) on reserve.tenants to reserve_booking_executor;
create policy booking_active_tenant on reserve.tenants for select to reserve_booking_executor
  using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id) and reserve_internal.has_capability(id,'appointments.create'));

create function reserve_internal.operator_can_book(target uuid) returns boolean
language sql stable security invoker set search_path='' as $$
  select reserve_internal.schedule_actor() is not null and exists(select from reserve.tenants where id=target and status='ACTIVE')
    and reserve_internal.current_membership_id(target) is not null and reserve_internal.has_capability(target,'appointments.create')
$$;

create table reserve_internal.customers (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references reserve.tenants(id),
  unique(tenant_id,id)
);
create table reserve_internal.booking_participants (
  tenant_id uuid not null, appointment_id uuid not null, customer_id uuid not null,
  participant_role text not null check(participant_role='PRIMARY'),
  primary key(tenant_id,appointment_id),
  foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id),
  foreign key(tenant_id,customer_id) references reserve_internal.customers(tenant_id,id)
);
-- One enabled tenant fence. Provisioning and source discovery are trusted DB operations.
create table reserve_internal.operator_booking_gates (
  tenant_id uuid primary key references reserve.tenants(id),
  generation bigint not null default 0
);
create table reserve_internal.operator_booking_locations (
  tenant_id uuid not null references reserve_internal.operator_booking_gates(tenant_id), location_id uuid not null,
  hours_required boolean not null, capacity_required boolean not null, primary key(tenant_id,location_id),
  foreign key(tenant_id,location_id) references reserve_internal.locations(tenant_id,id)
);
create table reserve_internal.operator_booking_services (
  tenant_id uuid not null, location_id uuid not null, service_id uuid not null, resources_required boolean not null,
  primary key(tenant_id,location_id,service_id),
  foreign key(tenant_id,location_id) references reserve_internal.operator_booking_locations(tenant_id,location_id),
  foreign key(tenant_id,service_id) references reserve_internal.services(tenant_id,id)
);
create table reserve_internal.operator_booking_policies (
  tenant_id uuid not null references reserve_internal.operator_booking_gates(tenant_id), staff_id uuid not null,
  grid_minutes integer not null check(grid_minutes between 1 and 1440), external_busy_required boolean not null,
  primary key(tenant_id,staff_id),
  foreign key(tenant_id,staff_id) references reserve_internal.staff_members(tenant_id,id)
);
create table reserve_internal.operator_booking_requests (
  tenant_id uuid not null, actor_user_id uuid not null, request_key uuid not null,
  actor_membership_id uuid not null references reserve.memberships(id), configuration_generation bigint not null check(configuration_generation>0),
  fingerprint jsonb not null, appointment_id uuid not null unique,
  primary key(tenant_id,actor_user_id,request_key),
  foreign key(tenant_id,actor_user_id) references reserve.memberships(tenant_id,user_id),
  foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id) deferrable initially deferred
);
create table reserve_internal.appointment_outbox (
  event_id uuid primary key default gen_random_uuid(), tenant_id uuid not null, appointment_id uuid not null,
  event_type text not null check(event_type='appointment.created'), revision integer not null check(revision=1),
  created_at timestamptz not null default statement_timestamp(), processing_state text not null default 'PENDING' check(processing_state='PENDING'),
  unique(tenant_id,appointment_id,event_type,revision),
  foreign key(tenant_id,appointment_id,revision) references reserve_internal.appointment_history(tenant_id,appointment_id,revision)
);

do $setup$
declare t text;
begin
  foreach t in array array['customers','booking_participants','operator_booking_gates','operator_booking_locations','operator_booking_services','operator_booking_policies','operator_booking_requests','appointment_outbox'] loop
    execute format('alter table reserve_internal.%I enable row level security',t);
    execute format('revoke all on reserve_internal.%I from public,anon,authenticated,service_role',t);
  end loop;
  foreach t in array array['customers','operator_booking_gates','operator_booking_locations','operator_booking_services','operator_booking_policies','staff_members','services','locations','tenant_business_settings','eligibility_links','appointments','appointment_history'] loop
    execute format('create policy operator_booking_read on reserve_internal.%I for select to reserve_booking_executor using (reserve_internal.operator_can_book(tenant_id))',t);
  end loop;
  foreach t in array array['booking_participants','appointment_outbox'] loop
    execute format('create policy operator_booking_insert on reserve_internal.%I for insert to reserve_booking_executor with check (reserve_internal.operator_can_book(tenant_id))',t);
  end loop;
end $setup$;
create policy operator_booking_claim on reserve_internal.operator_booking_requests for insert to reserve_booking_executor
  with check(reserve_internal.operator_can_book(tenant_id) and actor_user_id=reserve_internal.schedule_actor());
create policy operator_booking_receipt on reserve_internal.operator_booking_requests for select to reserve_booking_executor
  using(reserve_internal.operator_can_book(tenant_id) and actor_user_id=reserve_internal.schedule_actor());
create policy operator_booking_lock on reserve_internal.operator_booking_gates for update to reserve_booking_executor
  using(reserve_internal.operator_can_book(tenant_id)) with check(reserve_internal.operator_can_book(tenant_id));
create policy operator_booking_insert on reserve_internal.appointments for insert to reserve_booking_executor
  with check(reserve_internal.operator_can_book(tenant_id) and actor_user_id=reserve_internal.schedule_actor() and booking_source='ADMIN' and action_source='ADMIN' and revision=1);
create policy operator_booking_journal on reserve_internal.appointment_history for insert to reserve_booking_executor
  with check(reserve_internal.operator_can_book(tenant_id) and actor_user_id=reserve_internal.schedule_actor() and revision=1 and action_source='ADMIN');

grant select on reserve_internal.customers,reserve_internal.operator_booking_gates,reserve_internal.operator_booking_policies,
  reserve_internal.operator_booking_requests,reserve_internal.operator_booking_locations,reserve_internal.operator_booking_services to reserve_booking_executor;
grant update(generation) on reserve_internal.operator_booking_gates to reserve_booking_executor;
grant insert on reserve_internal.operator_booking_requests,reserve_internal.appointments,reserve_internal.appointment_history,
  reserve_internal.booking_participants,reserve_internal.appointment_outbox to reserve_booking_executor;
grant select(tenant_id,staff_id,status,occupied) on reserve_internal.appointments to reserve_booking_executor;
grant select(tenant_id,appointment_id,revision,new_snapshot) on reserve_internal.appointment_history to reserve_booking_executor;
grant select(tenant_id,id,name,public_display_name) on reserve_internal.staff_members to reserve_booking_executor;
grant select(tenant_id,id,name,price_minor_units,currency_override) on reserve_internal.services to reserve_booking_executor;
grant select(tenant_id,id,name,timezone_override) on reserve_internal.locations to reserve_booking_executor;
grant select(tenant_id,timezone,default_currency) on reserve_internal.tenant_business_settings to reserve_booking_executor;
grant select(tenant_id,kind,staff_id,service_id,enabled,price_override_minor_units) on reserve_internal.eligibility_links to reserve_booking_executor;

-- Config writers need no booking capability. This trigger can only advance an existing
-- fence in the affected tenant. A rollback also rolls back its generation change.
create function reserve_internal.advance_booking_fence() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if tg_op<>'INSERT' then update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=old.tenant_id; end if;
  if tg_op='INSERT' or (tg_op='UPDATE' and new.tenant_id<>old.tenant_id) then
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=new.tenant_id;
  end if;
  return null;
end $$;
grant select(tenant_id,generation),update(generation) on reserve_internal.operator_booking_gates to reserve_booking_fence_executor;
create policy config_fence_read on reserve_internal.operator_booking_gates for select to reserve_booking_fence_executor
  using(pg_trigger_depth()>0);
create policy config_fence_advance on reserve_internal.operator_booking_gates for update to reserve_booking_fence_executor
  using(pg_trigger_depth()>0) with check(pg_trigger_depth()>0);
grant create on schema reserve_internal to reserve_booking_fence_executor;
alter function reserve_internal.advance_booking_fence() owner to reserve_booking_fence_executor;
revoke create on schema reserve_internal from reserve_booking_fence_executor;
do $triggers$
declare t text;
begin
  foreach t in array array['operator_booking_locations','operator_booking_services','operator_booking_policies','tenant_business_settings','services','locations','staff_members','eligibility_links',
    'practitioner_schedule_revisions','availability_exception_revisions'] loop
    execute format('create trigger operator_booking_fence after insert or update or delete on reserve_internal.%I for each row execute function reserve_internal.advance_booking_fence()',t);
  end loop;
end $triggers$;

-- Read the durable result from the immutable creation revision even after a future move.
create function reserve_internal.initial_booking_result(target uuid, booking uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select jsonb_build_object('appointment_id',appointment_id,'booking_ref',new_snapshot->'booking_ref',
    'staff_id',new_snapshot->'staff_id','start_ms',new_snapshot->'start_ms')
  from reserve_internal.appointment_history where tenant_id=target and appointment_id=booking and revision=1
$$;

create function reserve_internal.unique_booking_instant(wall timestamp, zone text) returns timestamptz
language sql stable strict security invoker set search_path='' as $$
  select min(t) from reserve_internal.wall_instants(wall,zone) t having count(*)=1
$$;

-- SQL counterpart to practitionerDay.check for a single proposed minute. Inputs come
-- exclusively from read_service_day. Occupancy and enabled dependencies are checked by the writer.
create function reserve_internal.booking_minute_reason(d jsonb, proposed bigint, grid integer) returns text
language plpgsql stable security invoker set search_path='' as $$
declare
  stamp timestamptz := to_timestamp(proposed/1000.0); zone text := d->>'timezone';
  wall timestamp := stamp at time zone zone; day date := (d->>'date')::date;
  m integer := extract(hour from wall)::int*60 + extract(minute from wall)::int;
  pre integer := (d->>'buffer_before_minutes')::int; duration integer := (d->>'duration_minutes')::int;
  post integer := (d->>'buffer_after_minutes')::int; first_m integer := m-pre; last_m integer := m+duration+post;
  window_policy jsonb := d->'booking_window'; anchor boolean; coverage int4multirange;
  item jsonb; origin timestamp; origin_zone text; aligned integer;
  xstart timestamptz; xend timestamptz;
begin
  if (d->>'eligible')::boolean is distinct from true then return 'ineligible'; end if;
  if window_policy->>'earliest' is null or window_policy->>'latest' is null then return 'policy_unavailable'; end if;
  if wall::date<>day or reserve_internal.unique_booking_instant(wall,zone) is distinct from stamp
    or first_m<0 or last_m>1440 then return 'unavailable_start'; end if;
  select coalesce(range_agg(int4range((p->>'opens')::int,(p->>'closes')::int,'[)')),'{}'::int4multirange),
    coalesce(bool_or(m>=(p->>'opens')::int and m<(p->>'closes')::int and (m-(p->>'opens')::int)%grid=0),false)
    into coverage,anchor from jsonb_array_elements(d->'periods') p;
  for item in select * from jsonb_array_elements(d->'extra_periods') loop
    origin_zone := item->>'timezone';
    origin := (item->>'local_date')::date + (item->>'opens')::int*interval '1 minute';
    xstart := to_timestamp((item->>'start')::numeric/1000); xend := to_timestamp((item->>'end')::numeric/1000);
    if reserve_internal.unique_booking_instant(origin,origin_zone) is distinct from xstart or
      reserve_internal.unique_booking_instant((item->>'local_date')::date + (item->>'closes')::int*interval '1 minute',origin_zone) is distinct from xend
      then return 'policy_unavailable'; end if;
    aligned := floor(extract(epoch from ((stamp at time zone origin_zone)-origin))/60)::int;
    if stamp>=xstart and stamp<xend and aligned>=0 and aligned%grid=0 and
      reserve_internal.unique_booking_instant(origin+aligned*interval '1 minute',origin_zone)=stamp then anchor:=true; end if;
    if origin_zone=zone and origin::date=day then
      coverage:=coverage+int4multirange(int4range((item->>'opens')::int,(item->>'closes')::int,'[)'));
    else
      select coverage+coalesce(range_agg(int4range(n,n+1,'[)')),'{}'::int4multirange) into coverage
        from generate_series(first_m,last_m-1) n
        cross join lateral (select reserve_internal.unique_booking_instant(day+n*interval '1 minute',zone) as at) p
        where p.at>=xstart and p.at+interval '1 minute'<=xend;
    end if;
  end loop;
  if not anchor or not (coverage @> int4range(first_m,last_m,'[)')) then return 'unavailable_start'; end if;
  if reserve_internal.unique_booking_instant(day+first_m*interval '1 minute',zone) is distinct from stamp-pre*interval '1 minute'
    or reserve_internal.unique_booking_instant(day+(m+duration)*interval '1 minute',zone) is distinct from stamp+duration*interval '1 minute'
    or reserve_internal.unique_booking_instant(day+last_m*interval '1 minute',zone) is distinct from stamp+(duration+post)*interval '1 minute'
    then return 'unavailable_start'; end if;
  if proposed<(window_policy->>'earliest')::numeric or proposed>(window_policy->>'latest')::numeric then return 'booking_window'; end if;
  if exists(select from jsonb_array_elements(d->'exclusions') e where (e->>'start')::numeric<proposed+(duration+post)*60000::bigint
    and proposed-pre*60000::bigint<(e->>'end')::numeric) then return 'unavailable_start'; end if;
  return null;
end $$;

create function reserve_internal.operator_commit_time() returns timestamptz
language sql volatile security invoker set search_path='' as $$ select clock_timestamp() $$;

create function reserve_internal.create_operator_appointment(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; roster jsonb; staff_row jsonb; d jsonb; site_zone text; day date;
  stamp timestamptz; person uuid; policy reserve_internal.operator_booking_policies;
  reason text; first_reason text; snap record; result jsonb; generation_at_commit bigint;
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
          and reserve_internal.consumes_capacity(a.status) and a.occupied && int8range(
            create_operator_appointment.start_ms-(d->>'buffer_before_minutes')::bigint*60000,
            create_operator_appointment.start_ms+((d->>'duration_minutes')::bigint+(d->>'buffer_after_minutes')::bigint)*60000,'[)'))
          then reason:='capacity_conflict'; end if;
      end if;
    end if;
    if reason is null then exit; end if;
    first_reason:=coalesce(first_reason,reason);
    person:=null;
  end loop;
  if person is null then raise exception using errcode='PT409',message=coalesce(first_reason,'ineligible'); end if;

  if not exists(select from reserve_internal.customers c where c.tenant_id=target and c.id=customer)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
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
  ref:='VR-'||upper(substr(replace(booking::text,'-',''),1,20));
  insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,
    booking_source,action_source,actor_user_id,revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,
    price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    values(booking,target,ref,person,service,location,'SCHEDULED','NOT_REQUIRED','ADMIN','ADMIN',actor,1,
      snap.service_name,snap.staff_name,snap.location_name,d->>'timezone',site_zone,snap.price,
      case when snap.price is not null then snap.currency end,(d->>'duration_minutes')::int,(d->>'buffer_before_minutes')::int,
      (d->>'buffer_after_minutes')::int,(d#>>'{booking_window,min_notice_minutes}')::int,
      (d#>>'{booking_window,max_advance_days}')::int,policy.grid_minutes,start_ms);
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

revoke all on function reserve_internal.operator_commit_time(),reserve_internal.advance_booking_fence(),reserve_internal.operator_can_book(uuid),
  reserve_internal.initial_booking_result(uuid,uuid),reserve_internal.unique_booking_instant(timestamp,text),
  reserve_internal.booking_minute_reason(jsonb,bigint,integer) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.operator_commit_time(),reserve_internal.operator_can_book(uuid),reserve_internal.initial_booking_result(uuid,uuid),
  reserve_internal.unique_booking_instant(timestamp,text),reserve_internal.booking_minute_reason(jsonb,bigint,integer)
  to reserve_booking_executor;
grant reserve_booking_executor to postgres;
grant create on schema reserve_internal to reserve_booking_executor;
alter function reserve_internal.create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid) owner to reserve_booking_executor;
revoke create on schema reserve_internal from reserve_booking_executor;
create function public.reserve_create_operator_appointment(target uuid,service uuid,location uuid,start_ms bigint,
  selection text,practitioner uuid,customer uuid,request_key uuid) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.create_operator_appointment($1,$2,$3,$4,$5,$6,$7,$8)
$$;
revoke all on function public.reserve_create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid),
  reserve_internal.create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid),
  reserve_internal.create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid) to authenticated;
revoke reserve_booking_executor,reserve_schedule_executor,reserve_booking_fence_executor from postgres;
notify pgrst,'reload schema';
commit;
