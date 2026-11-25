-- Website-owned forward candidate, following the Staff link lifecycle candidate.
begin;
grant reserve_agenda_reader to postgres;
grant select(id) on reserve_internal.staff_user_links to reserve_agenda_reader;

create function reserve_internal.calendar_page(target uuid, local_day date, span integer, location uuid,
  practitioner uuid, after_start bigint, after_id uuid, expected_scope text)
returns jsonb language plpgsql stable security definer set search_path='' set plan_cache_mode=force_custom_plan as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); own_staff uuid; assignment uuid; zone text; day date;
  calendar_all boolean; appointment_all boolean; all_staff boolean; customer_all boolean; customer_own boolean;
  boundaries bigint[]; first_ms bigint; until_ms bigint; fingerprint text; items jsonb; more boolean;
begin
  if actor is null or not reserve_internal.has_capability(target,'tenant.read') or
    not exists(select from reserve.tenants where id=target and status='ACTIVE') then return '{"error":"access_denied"}'; end if;
  calendar_all:=reserve_internal.has_capability(target,'calendar.read_all');
  appointment_all:=reserve_internal.has_capability(target,'appointments.read_all');
  if (not calendar_all and not reserve_internal.has_capability(target,'calendar.read_own')) or
     (not appointment_all and not reserve_internal.has_capability(target,'appointments.read_own')) then return '{"error":"access_denied"}'; end if;
  select l.staff_id,l.id into own_staff,assignment from reserve_internal.staff_user_links l
    join reserve_internal.staff_members s on (s.tenant_id,s.id)=(l.tenant_id,l.staff_id)
    where l.tenant_id=target and l.user_id=actor and l.revoked_at is null and s.status='ACTIVE';
  all_staff:=calendar_all and appointment_all;
  if not all_staff and own_staff is null then return '{"error":"staff_link_required"}'; end if;
  customer_all:=reserve_internal.has_capability(target,'customers.read_all');
  customer_own:=reserve_internal.has_capability(target,'customers.read_assigned');
  select timezone into zone from reserve_internal.tenant_business_settings where tenant_id=target;
  if zone is null then return '{"error":"dependency_unavailable"}'; end if;
  day:=coalesce(local_day,(statement_timestamp() at time zone zone)::date);
  if span is null or span not in (1,7) or day not between date '1900-01-01' and date '2100-12-31'
    or ((after_start is null)<>(after_id is null)) or ((after_id is null)<>(expected_scope is null))
    or (after_id is not null and local_day is null) then return '{"error":"invalid_query"}'; end if;
  -- Each boundary is an independent local midnight. Repeated midnights use the earliest instant.
  select array_agg((extract(epoch from coalesce((select min(t) from reserve_internal.wall_instants((day+i)::timestamp,zone) t),
    (day+i)::timestamp at time zone zone))*1000)::bigint order by i) into boundaries from generate_series(0,span) i;
  first_ms:=boundaries[1]; until_ms:=boundaries[span+1];
  fingerprint:=md5(jsonb_build_array(target,actor,assignment,calendar_all,appointment_all,customer_all,customer_own,
    zone,day,span,location,practitioner)::text);
  if expected_scope is not null and expected_scope<>fingerprint then return '{"error":"cursor_expired"}'; end if;
  if practitioner is not null and ((not all_staff and practitioner<>own_staff)
    or not exists(select from reserve_internal.staff_members where tenant_id=target and id=practitioner)
      and not exists(select from reserve_internal.appointments a where a.tenant_id=target and a.staff_id=practitioner
        and a.start_ms>first_ms-604800000 and a.start_ms<until_ms and a.service_end_ms>first_ms))
    then return '{"error":"filter_unavailable"}'; end if;
  if location is not null and (not exists(select from reserve_internal.locations where tenant_id=target and id=location)
    or (not all_staff and not exists(select from reserve_internal.appointments a where a.tenant_id=target and
      a.staff_id=own_staff and a.location_id=location and a.start_ms>first_ms-604800000 and a.start_ms<until_ms and a.service_end_ms>first_ms)))
    then return '{"error":"filter_unavailable"}'; end if;
  with candidates as materialized (
    select a.id,a.start_ms,a.service_end_ms,a.staff_id,a.location_id,a.staff_name,a.location_name,a.service_name,a.revision,a.status,a.confirmation
    from reserve_internal.appointments a where a.tenant_id=target and (all_staff or a.staff_id=own_staff)
      and (practitioner is null or a.staff_id=practitioner) and (location is null or a.location_id=location)
      and first_ms<until_ms and a.start_ms>first_ms-604800000 and a.start_ms<until_ms and a.service_end_ms>first_ms
      and (after_id is null or (a.start_ms,a.id)>(after_start,after_id))
    order by a.start_ms,a.id limit 26
  ), page as (select * from candidates order by start_ms,id limit 25)
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',p.id,'start',p.start_ms,'end',p.service_end_ms,
    'staff',p.staff_name,'staffId',p.staff_id,'location',p.location_name,'locationId',p.location_id,'service',p.service_name,
    'revision',p.revision,'status',p.status,'confirmation',p.confirmation,'customer',c.given_name))
    order by p.start_ms,p.id),'[]'),(select count(*)>25 from candidates) into items,more
    from page p left join reserve_internal.booking_participants b on b.tenant_id=target and b.appointment_id=p.id
      and (customer_all or (customer_own and p.staff_id=own_staff))
    left join reserve_internal.customer_profiles c on c.tenant_id=b.tenant_id and c.customer_id=b.customer_id;
  return jsonb_build_object('day',day,'timezone',zone,'first',first_ms,'until',until_ms,'items',items,'more',more,
    'boundaries',boundaries,'scope',fingerprint);
end $$;
grant create on schema reserve_internal to reserve_agenda_reader;
alter function reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text) owner to reserve_agenda_reader;
revoke create on schema reserve_internal from reserve_agenda_reader;
revoke reserve_agenda_reader from postgres;
create function public.reserve_calendar_page(target uuid,local_day date default null,span integer default 1,
  location uuid default null,practitioner uuid default null,after_start bigint default null,after_id uuid default null,expected_scope text default null)
returns jsonb language sql stable security invoker set search_path='' as $$
  select reserve_internal.calendar_page(target,local_day,span,location,practitioner,after_start,after_id,expected_scope)
$$;
revoke all on function public.reserve_calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text),
  reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text),
  reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text) to authenticated;
notify pgrst,'reload schema';
commit;
