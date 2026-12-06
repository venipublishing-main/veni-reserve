-- Website forward candidate after v56. All membership and consent reads use
-- the current SQL statement snapshot. No caller-supplied identity or role.
begin;
grant reserve_workspace_reader,reserve_schedule_executor to postgres;

create function reserve_internal.current_permission_rows(wanted text[], enabled_only boolean)
returns table (tenant_id uuid, code text)
language sql stable security definer set search_path='' as $$
  select distinct m.tenant_id, rp.permission_code
    from reserve.memberships m
    join reserve.users u on u.id=m.user_id
    join reserve.tenants t on t.id=m.tenant_id
    join reserve.membership_roles mr on mr.membership_id=m.id
    join reserve.roles r on r.id=mr.role_id
    join reserve.role_permissions rp on rp.role_id=r.id
   where m.user_id=(select reserve_internal.business_user_id())
     and (select reserve_internal.schedule_actor()) is not null
     and m.status='ACTIVE' and (not enabled_only or t.status in ('SETUP','ACTIVE'))
     and (r.kind='SYSTEM' or (r.kind='CUSTOM' and r.tenant_id=m.tenant_id))
     and rp.permission_code=any(wanted)
$$;
alter function reserve_internal.current_permission_rows(text[],boolean) owner to postgres;
revoke all on function reserve_internal.current_permission_rows(text[],boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.current_permission_rows(text[],boolean) to reserve_workspace_reader,reserve_schedule_executor;

alter policy workspace_identity on reserve.tenants using (
 id in (select tenant_id from reserve_internal.current_permission_rows(array['tenant.read'],false))
);
alter policy workspace_identity_settings on reserve_internal.tenant_business_settings using (
 tenant_id in (select tenant_id from reserve_internal.current_permission_rows(array['tenant.read'],true))
);

-- A private transaction-bound public booking continues through its original
-- predicate. For operator reads the uncorrelated subquery is shared across rows.
alter policy appointment_occupancy_read on reserve_internal.appointments using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy exception_read on reserve_internal.availability_exception_revisions using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy schedule_eligibility_read on reserve_internal.eligibility_links using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy exception_location_read on reserve_internal.locations using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy schedule_read on reserve_internal.practitioner_schedule_revisions using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy schedule_service_read on reserve_internal.services using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy schedule_staff_read on reserve_internal.staff_members using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);
alter policy schedule_timezone_read on reserve_internal.tenant_business_settings using (
  case when current_setting('reserve.public_commit_scope',true)='active'
    then reserve_internal.schedule_access(tenant_id,false)
    else tenant_id in (select p.tenant_id from reserve_internal.current_permission_rows(
      array['availability.manage_all','availability.read_all'],true) p)
  end
);

create or replace function reserve_internal.workspace_context(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare choices jsonb; selected_id uuid := target; selected jsonb;
begin
  if reserve_internal.schedule_actor() is null then return '{"error":"access_denied"}'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name)
    order by s.display_name nulls last,t.id),'[]') into choices
    from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id;
  if selected_id is null and jsonb_array_length(choices)=1 then selected_id := (choices->0->>'id')::uuid; end if;
  if selected_id is not null then
    select jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name,'timezone',s.timezone,
      'locale',s.default_locale,'currency',s.default_currency,'staffPlural',s.staff_member_plural,
      'capabilities', coalesce((select jsonb_agg(code order by code) from reserve_internal.current_permission_rows(array[
        'requests.list','requests.read','requests.accept','requests.decline','tenant.read','tenant.settings_manage','calendar.read_all','calendar.read_own','appointments.read_all',
        'appointments.create','appointments.read_own','appointments.update_all','appointments.cancel_all','customers.create','customers.update','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.manage_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read'], true) c
        where t.status in ('SETUP','ACTIVE') and c.tenant_id=t.id),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;


create or replace function reserve_internal.read_no_preference_day(target uuid, service uuid, location uuid, on_date date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  zone text; first_at timestamptz; until_at timestamptz; roster jsonb; business_zone text; invalid_zone boolean;
begin
  if not reserve_internal.schedule_access(target,false) then
    raise insufficient_privilege using message='Service day unavailable';
  end if;
  if on_date is null or on_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Invalid local date';
  end if;
  select coalesce(l.timezone_override,b.timezone), b.timezone into zone,business_zone
    from reserve_internal.locations l
    join reserve_internal.services s on s.tenant_id=l.tenant_id and s.id=service
    left join reserve_internal.tenant_business_settings b on b.tenant_id=l.tenant_id
    where l.tenant_id=target and l.id=location;
  if not found then raise insufficient_privilege using message='Service day unavailable'; end if;
  if zone is null then raise exception using errcode='22023',message='Configure the location timezone'; end if;
  select min(t) into first_at from reserve_internal.wall_instants(on_date::timestamp,zone) t having count(*)=1;
  select min(t) into until_at from reserve_internal.wall_instants((on_date+1)::timestamp,zone) t having count(*)=1;
  if first_at is null or until_at is null or until_at <= first_at then
    raise exception using errcode='22023',message='Unresolvable location day boundary';
  end if;

  -- Discover eligible public participants once. Named/internal eligibility stays
  -- in service_day_for_channel. Returned day objects retain the v56 contract.
  with service_settings as materialized (
    select s.duration_minutes,s.buffer_before_minutes,s.buffer_after_minutes,s.min_notice_minutes,s.max_advance_days,
      reserve_internal.booking_window(reserve_internal.booking_evaluation_time(),zone,
      coalesce(s.min_notice_minutes,b.min_notice_minutes),coalesce(s.max_advance_days,b.max_advance_days)) as window
    from reserve_internal.services s join reserve_internal.locations l on l.tenant_id=s.tenant_id and l.id=location
    left join reserve_internal.tenant_business_settings b on b.tenant_id=s.tenant_id
    where s.tenant_id=target and s.id=service and s.status='ACTIVE' and s.online_bookable and l.status='ACTIVE'
      and exists(select from reserve_internal.eligibility_links vl where vl.tenant_id=target and vl.kind='SERVICE_LOCATION'
        and vl.service_id=service and vl.location_id=location and vl.enabled)
  ), eligible as materialized (
    select p.id, p.sort_order, coalesce(schedule.timezone,business_zone) staff_zone,
      coalesce(schedule.revision,0) revision,coalesce(schedule.week,'[[],[],[],[],[],[],[]]'::jsonb) week,
      jsonb_build_object('tenant_id',target,'service_id',service,'staff_id',p.id,'location_id',location,
        'mode','NO_PREFERENCE','eligible',true,'online_bookable',true,
        'duration_minutes',coalesce(ss.duration_override_minutes,s.duration_minutes),
        'buffer_before_minutes',coalesce(ss.buffer_before_override_minutes,s.buffer_before_minutes),
        'buffer_after_minutes',coalesce(ss.buffer_after_override_minutes,s.buffer_after_minutes),
        'min_notice_minutes',s.min_notice_minutes,'max_advance_days',s.max_advance_days,'booking_window',s.window) identity
    from service_settings s join reserve_internal.eligibility_links ss
      on ss.tenant_id=target and ss.kind='STAFF_SERVICE' and ss.service_id=service and ss.enabled
      and ss.online_bookable_override is not false
    join reserve_internal.staff_members p on p.tenant_id=target and p.id=ss.staff_id and p.status='ACTIVE'
      and p.online_bookable and p.no_preference_eligible
    left join lateral (select sr.week,sr.timezone,sr.revision from reserve_internal.practitioner_schedule_revisions sr
      where sr.tenant_id=target and sr.staff_id=p.id order by sr.revision desc limit 1) schedule on true
    where exists(select from reserve_internal.eligibility_links sl where sl.tenant_id=target and sl.kind='STAFF_LOCATION'
      and sl.location_id=location and sl.staff_id=p.id and sl.enabled)
  ), dates as materialized (
    select distinct z.staff_zone,(tick at time zone z.staff_zone)::date as staff_date
    from (select distinct staff_zone from eligible) z
    cross join generate_series(first_at,until_at-interval '1 minute',interval '1 minute') tick
    where (tick at time zone zone)::date=on_date
  ), envelopes as materialized (
    select d.*,reserve_internal.exception_window(d.staff_date,d.staff_zone,null,null) as occupied from dates d
  ), current_exceptions as materialized (
    select x.staff_id,x.location_id,x.blocked,x.exception_id,x.effect,x.opens,x.closes,
      jsonb_build_object('exception_id',x.exception_id,'revision',x.revision,'staff_id',x.staff_id,
        'location_id',x.location_id,'local_date',x.local_date,'timezone',x.timezone,
        'start',extract(epoch from lower(x.blocked))*1000,'end',extract(epoch from upper(x.blocked))*1000) item
    from reserve_internal.availability_exception_revisions x
    where x.tenant_id=target and not x.cancelled
      and exists(select from envelopes d where d.occupied && x.blocked)
      and not exists(select from reserve_internal.availability_exception_revisions n
        where n.tenant_id=target and n.exception_id=x.exception_id and n.revision>x.revision)
  ), candidates as (
    select e.id,e.sort_order,e.staff_zone,jsonb_agg(e.identity || jsonb_build_object(
      'revision',e.revision,'timezone',e.staff_zone,'date',d.staff_date,
      'periods',e.week->(extract(dow from d.staff_date)::int),
      'exclusions',coalesce(ex.exclusions,'[]'::jsonb),'extra_periods',coalesce(ex.extra,'[]'::jsonb))
      order by d.staff_date) days
    from eligible e join envelopes d using(staff_zone)
    left join lateral (select jsonb_agg(x.item order by x.exception_id) filter(where x.effect='unavailable') exclusions,
      jsonb_agg(x.item || jsonb_build_object('opens',coalesce(x.opens,0),'closes',coalesce(x.closes,1440))
        order by x.exception_id) filter(where x.effect='extra') extra from current_exceptions x
      where x.blocked && d.occupied and (x.staff_id=e.id or x.location_id=location)) ex on true
    group by e.id,e.sort_order,e.staff_zone
  )
  select coalesce(jsonb_agg(jsonb_build_object('staff_id',id,'sort_order',sort_order,'timezone',staff_zone,'days',days)
    order by sort_order,id),'[]'::jsonb),business_zone is null and exists(select from eligible)
    into roster,invalid_zone from candidates;
  if invalid_zone then raise exception using errcode='22023',message='Configure the business timezone'; end if;
  return jsonb_build_object('tenant_id',target,'service_id',service,'location_id',location,'date',on_date,
    'timezone',zone,'start',extract(epoch from first_at)*1000,'end',extract(epoch from until_at)*1000,
    'candidate_count',jsonb_array_length(roster),'candidates',roster);
end $$;
revoke reserve_workspace_reader,reserve_schedule_executor from postgres;
notify pgrst,'reload schema';
commit;
