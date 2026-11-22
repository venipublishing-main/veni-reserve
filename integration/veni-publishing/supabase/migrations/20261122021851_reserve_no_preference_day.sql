-- Website candidate after M3.4. One read snapshot, under the M3.2 executor's RLS.
begin;
grant reserve_schedule_executor to postgres;
grant select(sort_order) on reserve_internal.staff_members to reserve_schedule_executor;

create function reserve_internal.read_no_preference_day(target uuid, service uuid, location uuid, on_date date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  zone text; first_at timestamptz; until_at timestamptz; roster jsonb;
begin
  if not reserve_internal.schedule_access(target,false) then
    raise insufficient_privilege using message='Service day unavailable';
  end if;
  if on_date is null or on_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Invalid local date';
  end if;
  select coalesce(l.timezone_override,b.timezone) into zone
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

  -- The enabled Staff-Service index narrows discovery. M3.4 is the authority for
  -- all eligibility gates and overrides, including hidden No Preference participants.
  with initial as materialized (
    select p.id,p.sort_order,reserve_internal.read_service_day(target,service,p.id,location,on_date,'NO_PREFERENCE') as projection
    from reserve_internal.eligibility_links e join reserve_internal.staff_members p
      on p.tenant_id=e.tenant_id and p.id=e.staff_id
    where e.tenant_id=target and e.kind='STAFF_SERVICE' and e.service_id=service and e.enabled
  ), eligible as materialized (
    select *,projection->>'timezone' as staff_zone from initial where projection->'eligible'='true'::jsonb
  ), dates as materialized (
    -- Minute precision matches all M2 periods/grids. Compute coverage once per distinct
    -- zone, including either side of a clock or local calendar-date transition.
    select distinct zones.staff_zone,(tick at time zone zones.staff_zone)::date as staff_date
    from (select distinct staff_zone from eligible) zones
    cross join generate_series(first_at,until_at-interval '1 minute',interval '1 minute') tick
    where (tick at time zone zone)::date=on_date
  ), candidates as (
    select e.id,e.sort_order,e.staff_zone,jsonb_agg(case when d.staff_date=on_date then e.projection
      else reserve_internal.read_service_day(target,service,e.id,location,d.staff_date,'NO_PREFERENCE') end
      order by d.staff_date) as days
    from eligible e join dates d using(staff_zone)
    group by e.id,e.sort_order,e.staff_zone
  )
  select coalesce(jsonb_agg(jsonb_build_object('staff_id',id,'sort_order',sort_order,'timezone',staff_zone,'days',days)
    order by sort_order,id),'[]'::jsonb) into roster from candidates;

  return jsonb_build_object('tenant_id',target,'service_id',service,'location_id',location,'date',on_date,
    'timezone',zone,'start',extract(epoch from first_at)*1000,'end',extract(epoch from until_at)*1000,
    'candidate_count',jsonb_array_length(roster),'candidates',roster);
end $$;

grant create on schema reserve_internal to reserve_schedule_executor;
alter function reserve_internal.read_no_preference_day(uuid,uuid,uuid,date) owner to reserve_schedule_executor;
revoke create on schema reserve_internal from reserve_schedule_executor;
create function public.reserve_read_no_preference_day(target uuid, service uuid, location uuid, on_date date)
returns jsonb language sql stable security invoker set search_path='' as $$
  select reserve_internal.read_no_preference_day($1,$2,$3,$4)
$$;
revoke all on function public.reserve_read_no_preference_day(uuid,uuid,uuid,date),
  reserve_internal.read_no_preference_day(uuid,uuid,uuid,date) from public,anon,authenticated,service_role;
grant execute on function public.reserve_read_no_preference_day(uuid,uuid,uuid,date),
  reserve_internal.read_no_preference_day(uuid,uuid,uuid,date) to authenticated;
revoke reserve_schedule_executor from postgres;
notify pgrst,'reload schema';
commit;
