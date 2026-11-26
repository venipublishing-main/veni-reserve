-- Website adoption candidate following Reserve v41.
begin;
grant reserve_settings_executor,reserve_lifecycle_executor,reserve_agenda_reader to postgres;
grant create on schema reserve_internal to reserve_settings_executor,reserve_lifecycle_executor;
alter table reserve_internal.tenant_business_settings add column no_show_grace_minutes integer not null default 15
  check (no_show_grace_minutes between 0 and 1440);
grant select(no_show_grace_minutes) on reserve_internal.tenant_business_settings to reserve_agenda_reader,reserve_lifecycle_executor;
grant update(no_show_grace_minutes) on reserve_internal.tenant_business_settings to reserve_settings_executor;

-- The clock takes no caller arguments. Booking evaluation uses PostgreSQL statement time.
create function reserve_internal.no_show_due(start_ms bigint, grace integer) returns boolean
language sql stable strict security invoker set search_path='' as $$
  select extract(epoch from reserve_internal.booking_evaluation_time())*1000 >= start_ms + grace::bigint*60000
$$;
revoke all on function reserve_internal.no_show_due(bigint,integer) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.no_show_due(bigint,integer),reserve_internal.booking_evaluation_time()
  to reserve_agenda_reader,reserve_lifecycle_executor;

create function reserve_internal.read_no_show_grace(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if reserve_internal.schedule_actor() is null or not (reserve_internal.tenant_access_enabled(target)
    and reserve_internal.has_capability(target,'tenant.settings_manage')) then
    raise insufficient_privilege using message='Booking settings unavailable';
  end if;
  select jsonb_build_object('revision',s.revision,'no_show_grace_minutes',s.no_show_grace_minutes) into result
    from reserve_internal.tenant_business_settings s where s.tenant_id=target;
  return coalesce(result,jsonb_build_object('revision',0,'no_show_grace_minutes',null));
end $$;

alter function reserve_internal.read_no_show_grace(uuid) owner to reserve_settings_executor;
create function public.reserve_read_no_show_grace(target uuid) returns jsonb
language sql stable security invoker set search_path='' as $$select reserve_internal.read_no_show_grace($1)$$;
revoke all on function reserve_internal.read_no_show_grace(uuid),public.reserve_read_no_show_grace(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.read_no_show_grace(uuid),public.reserve_read_no_show_grace(uuid) to authenticated;

create function reserve_internal.save_no_show_grace(target uuid,expected integer,minutes integer)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid := reserve_internal.schedule_actor(); stamp timestamptz := statement_timestamp(); rev integer;
begin
  if actor is null or not (reserve_internal.tenant_access_enabled(target)
    and reserve_internal.has_capability(target,'tenant.settings_manage')) then
    raise insufficient_privilege using message='Booking settings unavailable';
  end if;
  if expected is null or expected < 1 or minutes is null or minutes not between 0 and 1440 then
    raise exception using errcode='22023',message='Invalid arrival grace';
  end if;
  update reserve_internal.tenant_business_settings s set no_show_grace_minutes=minutes,
    revision=s.revision+1,updated_at=stamp where s.tenant_id=target and s.revision=expected returning revision into rev;
  if not found then raise sqlstate 'PT409' using message='Booking settings revision conflict'; end if;
  insert into reserve_internal.tenant_business_settings_changes
    (tenant_id,revision,action,occurred_at,actor_user_id,actor_membership_id,booking_defaults)
    values(target,rev,'settings.updated',stamp,actor,reserve_internal.current_membership_id(target),
      jsonb_build_object('no_show_grace_minutes',minutes));
  return jsonb_build_object('revision',rev,'no_show_grace_minutes',minutes);
end $$;
alter function reserve_internal.save_no_show_grace(uuid,integer,integer) owner to reserve_settings_executor;
create function public.reserve_save_no_show_grace(target uuid,expected integer,minutes integer) returns jsonb
language sql volatile security invoker set search_path='' as $$select reserve_internal.save_no_show_grace($1,$2,$3)$$;
revoke all on function public.reserve_save_no_show_grace(uuid,integer,integer),reserve_internal.save_no_show_grace(uuid,integer,integer)
 from public,anon,authenticated,service_role;
grant execute on function public.reserve_save_no_show_grace(uuid,integer,integer),reserve_internal.save_no_show_grace(uuid,integer,integer) to authenticated;

create or replace function reserve_internal.transition_operator_appointment(target uuid, booking uuid, expected integer, request_key uuid, new_status text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare visit record;
begin
  if not reserve_internal.has_capability(target,'tenant.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if new_status='NO_SHOW' then
    if not reserve_internal.appointment_authority(target,'appointments.read_all')
       or not reserve_internal.appointment_authority(target,'appointments.update_all') then
      raise exception using errcode='PT403',message='unauthorized';
    end if;
    if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    if num_nonnulls(booking,expected,request_key)<>3 or expected<1 then raise exception using errcode='PT400',message='invalid_input'; end if;
    -- M4 checks the original fingerprint before touching any operational row on replay.
    if not exists(select from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
      and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='status_changed'
      and r.request_key=transition_operator_appointment.request_key) then
      select a.status,a.revision,a.start_ms,s.no_show_grace_minutes as grace into visit
        from reserve_internal.appointments a join reserve_internal.tenant_business_settings s using(tenant_id)
        where a.tenant_id=target and a.id=booking;
      if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
      if visit.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
      if visit.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
      if not reserve_internal.no_show_due(visit.start_ms,visit.grace) then raise exception using errcode='PT409',message='too_early'; end if;
    end if;
  end if;
  return reserve_internal.change_appointment(target,booking,expected,request_key,'status_changed',null,null,null,null,null,new_status);
end $$;

create function reserve_internal.mark_no_show(target uuid, booking uuid, expected integer, request_key uuid, receipt_only boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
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
  if receipt_only and not exists (
    select from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
      and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='status_changed'
      and r.request_key=mark_no_show.request_key
  ) then return '{"recorded":false}'; end if;
  -- M4 verifies the complete fingerprint on recovery. Its locked transition graph
  -- has exactly one incoming edge to NO_SHOW, from SCHEDULED.
  return reserve_internal.transition_operator_appointment(target,booking,expected,request_key,'NO_SHOW')||jsonb_build_object('target_status','NO_SHOW');
end $$;
alter function reserve_internal.mark_no_show(uuid,uuid,integer,uuid,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_mark_no_show(target uuid,booking uuid,expected integer,request_key uuid,receipt_only boolean)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.mark_no_show($1,$2,$3,$4,$5)
$$;
revoke all on function reserve_internal.mark_no_show(uuid,uuid,integer,uuid,boolean),
  public.reserve_mark_no_show(uuid,uuid,integer,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.mark_no_show(uuid,uuid,integer,uuid,boolean),
  public.reserve_mark_no_show(uuid,uuid,integer,uuid,boolean) to authenticated;

create or replace function reserve_internal.appointment_detail(target uuid,booking uuid,after_revision integer,expected_revision integer)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); own_staff uuid; all_visits boolean; entry record;
 grace integer; zone text; customer text; events jsonb; more boolean:=false; result jsonb;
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
 select timezone,no_show_grace_minutes into zone,grace from reserve_internal.tenant_business_settings where tenant_id=target;
 if zone is null then return '{"error":"dependency_unavailable"}'; end if;
 if reserve_internal.has_capability(target,'customers.read_all') or (entry.staff_id=own_staff and reserve_internal.has_capability(target,'customers.read_assigned')) then
   select c.given_name into customer from reserve_internal.booking_participants b join reserve_internal.customer_profiles c
    on (c.tenant_id,c.customer_id)=(b.tenant_id,b.customer_id) where b.tenant_id=target and b.appointment_id=booking;
 end if;
 result:=jsonb_strip_nulls(jsonb_build_object('reference',entry.booking_ref,'revision',entry.revision,'timezone',zone,
   'start',entry.start_ms,'end',entry.service_end_ms,'service',entry.service_name,'practitioner',entry.staff_name,'location',entry.location_name,
   'duration',entry.duration_minutes,'before',entry.buffer_before_minutes,'after',entry.buffer_after_minutes,'status',entry.status,
   'confirmation',entry.confirmation,'source',entry.booking_source,'participant',customer));
 if entry.status='SCHEDULED' then result:=result||jsonb_build_object('noShowGrace',grace,'noShowEligible',reserve_internal.no_show_due(entry.start_ms,grace)); end if;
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

create or replace function reserve_internal.today_agenda(target uuid, local_day date, location uuid,
  section text, after_start bigint, after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' set plan_cache_mode=force_custom_plan as $$
declare actor uuid:=reserve_internal.schedule_actor(); zone text; grace integer; day date; first_ms bigint; last_ms bigint;
  now_ms bigint:=floor(extract(epoch from reserve_internal.booking_evaluation_time())*1000); own_staff uuid;
  read_all boolean; customer_all boolean; customer_assigned boolean; items jsonb; more boolean;
begin
  if actor is null or not reserve_internal.has_capability(target,'tenant.read')
    or not exists(select from reserve.tenants where id=target and status='ACTIVE') then return '{"error":"access_denied"}'; end if;
  read_all:=reserve_internal.has_capability(target,'appointments.read_all');
  if not read_all and not reserve_internal.has_capability(target,'appointments.read_own') then return '{"error":"access_denied"}'; end if;
  select l.staff_id into own_staff from reserve_internal.staff_user_links l
    join reserve_internal.staff_members s on (s.tenant_id,s.id)=(l.tenant_id,l.staff_id)
    where l.tenant_id=target and l.user_id=actor and l.revoked_at is null and s.status='ACTIVE';
  if not read_all and own_staff is null then return '{"error":"staff_link_required"}'; end if;
  customer_all:=reserve_internal.has_capability(target,'customers.read_all');
  customer_assigned:=reserve_internal.has_capability(target,'customers.read_assigned');
  select timezone,no_show_grace_minutes into zone,grace from reserve_internal.tenant_business_settings where tenant_id=target;
  if zone is null then return '{"error":"dependency_unavailable"}'; end if;
  day:=coalesce(local_day,(statement_timestamp() at time zone zone)::date);
  if day not between date '1900-01-01' and date '2100-12-31' or section is null or section not in ('agenda','upcoming','attention')
    or ((after_id is null) <> (after_start is null)) then return '{"error":"invalid_query"}'; end if;
  -- Both adjacent days use the first occurrence of a repeated midnight.
  select extract(epoch from coalesce(min(t),day::timestamp at time zone zone))*1000 into first_ms
    from reserve_internal.wall_instants(day::timestamp,zone) t;
  select extract(epoch from coalesce(min(t),(day+1)::timestamp at time zone zone))*1000 into last_ms
    from reserve_internal.wall_instants((day+1)::timestamp,zone) t;
  if location is not null and (not exists(select from reserve_internal.locations where tenant_id=target and id=location)
    or (not read_all and not exists(select from reserve_internal.appointments a where a.tenant_id=target
      and a.staff_id=own_staff and a.location_id=location and a.start_ms>first_ms-604800000 and a.start_ms<last_ms
      and a.service_end_ms>first_ms))) then return '{"error":"location_unavailable"}'; end if;
  -- The canonical duration constraint caps lookback at seven days, including terminal appointments.
  with candidates as materialized (
    select a.id,a.start_ms,a.service_end_ms,a.location_id,a.status,a.confirmation,a.revision,a.staff_name,a.location_name,a.service_name,a.staff_id
    from reserve_internal.appointments a where a.tenant_id=target and (read_all or a.staff_id=own_staff)
      and first_ms<last_ms and a.start_ms>first_ms-604800000 and a.start_ms<last_ms and a.service_end_ms>first_ms
      and (location is null or a.location_id=location)
      and (after_id is null or (a.start_ms,a.id)>(after_start,after_id))
      and (section='agenda' or (section='upcoming' and a.start_ms>=now_ms and a.status='SCHEDULED')
        or (section='attention' and a.status in ('SCHEDULED','CHECKED_IN') and
          (a.confirmation='DECLINED' or (a.start_ms<=now_ms and a.status='SCHEDULED'))))
    order by a.start_ms,a.id limit 26
  ), page as (select * from candidates order by start_ms,id limit 25)
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',p.id,'revision',p.revision,
    'start',p.start_ms,'end',p.service_end_ms,'service',p.service_name,'location',p.location_name,'locationId',p.location_id,
    'staff',p.staff_name,'status',p.status,'confirmation',p.confirmation,'customer',c.given_name,'potentialNoShow',case when p.status='SCHEDULED' and reserve_internal.no_show_due(p.start_ms,grace) then true end))
    order by p.start_ms,p.id),'[]'),(select count(*)>25 from candidates) into items,more
    from page p left join reserve_internal.booking_participants b on b.tenant_id=target and b.appointment_id=p.id
      and (customer_all or (customer_assigned and p.staff_id=own_staff))
    left join reserve_internal.customer_profiles c on c.tenant_id=b.tenant_id and c.customer_id=b.customer_id;
  return jsonb_build_object('day',day,'timezone',zone,'first',first_ms,'until',last_ms,'items',items,'more',more);
end $$;
revoke create on schema reserve_internal from reserve_lifecycle_executor,reserve_settings_executor;
revoke reserve_settings_executor,reserve_lifecycle_executor,reserve_agenda_reader from postgres;
notify pgrst,'reload schema';
commit;
