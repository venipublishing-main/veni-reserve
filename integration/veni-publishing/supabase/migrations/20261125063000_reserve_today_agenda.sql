-- Local Website adoption candidate, after canonical Reserve admission.
begin;
create role reserve_agenda_reader nologin noinherit nobypassrls;
create role reserve_staff_link_manager nologin noinherit nobypassrls;
grant reserve_agenda_reader, reserve_staff_link_manager to postgres;
grant usage on schema reserve,reserve_internal to reserve_agenda_reader,reserve_staff_link_manager;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.has_capability(uuid,text)
  to reserve_agenda_reader,reserve_staff_link_manager;

-- One continuous assignment per row; revoked assignments remain audit evidence.
create table reserve_internal.staff_user_links (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  staff_id uuid not null,
  user_id uuid not null,
  established_by uuid not null,
  established_at timestamptz not null default statement_timestamp(),
  revoked_by uuid,
  revoked_at timestamptz,
  check ((revoked_by is null) = (revoked_at is null)),
  check (established_by <> user_id and revoked_by is distinct from user_id),
  foreign key (tenant_id,staff_id) references reserve_internal.staff_members(tenant_id,id),
  foreign key (tenant_id,user_id) references reserve.memberships(tenant_id,user_id),
  foreign key (tenant_id,established_by) references reserve.memberships(tenant_id,user_id),
  foreign key (tenant_id,revoked_by) references reserve.memberships(tenant_id,user_id)
);
create unique index staff_user_active_user on reserve_internal.staff_user_links(tenant_id,user_id) where revoked_at is null;
create unique index staff_user_active_staff on reserve_internal.staff_user_links(tenant_id,staff_id) where revoked_at is null;
alter table reserve_internal.staff_user_links enable row level security;
revoke all on reserve_internal.staff_user_links from public,anon,authenticated,service_role;
grant select on reserve_internal.staff_user_links to reserve_staff_link_manager;
grant insert(tenant_id,staff_id,user_id,established_by), update(revoked_at,revoked_by)
  on reserve_internal.staff_user_links to reserve_staff_link_manager;
create policy manage_links_read on reserve_internal.staff_user_links for select to reserve_staff_link_manager using(true);
create policy manage_links_add on reserve_internal.staff_user_links for insert to reserve_staff_link_manager
  with check(established_by=reserve_internal.schedule_actor() and revoked_at is null);
create policy manage_links_end on reserve_internal.staff_user_links for update to reserve_staff_link_manager
  using(revoked_at is null) with check(revoked_by=reserve_internal.schedule_actor() and revoked_at is not null);
grant select(tenant_id,staff_id,user_id,revoked_at) on reserve_internal.staff_user_links to reserve_agenda_reader;
create policy agenda_link on reserve_internal.staff_user_links for select to reserve_agenda_reader
  using(user_id=(select reserve_internal.schedule_actor()) and revoked_at is null);
grant select(id,status) on reserve.tenants to reserve_staff_link_manager,reserve_agenda_reader;
create policy agenda_business on reserve.tenants for select to reserve_staff_link_manager,reserve_agenda_reader using(status='ACTIVE');
grant select(tenant_id,id,status) on reserve_internal.staff_members to reserve_staff_link_manager,reserve_agenda_reader;
create policy agenda_staff on reserve_internal.staff_members for select to reserve_staff_link_manager,reserve_agenda_reader using(status='ACTIVE');
grant select(tenant_id,user_id,status) on reserve.memberships to reserve_staff_link_manager;
create policy link_member on reserve.memberships for select to reserve_staff_link_manager using(status='ACTIVE');

create function reserve_internal.set_staff_user_link(target uuid, staff uuid, member_user uuid, revoke_link boolean, expected_link uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid := reserve_internal.schedule_actor(); link uuid;
begin
  if actor is null or actor=member_user or not reserve_internal.has_capability(target,'tenant.read')
    or not reserve_internal.has_capability(target,'members.manage') or not reserve_internal.has_capability(target,'staff.manage')
    or not exists(select from reserve.tenants where id=target and status='ACTIVE')
    then return '{"error":"access_denied"}'; end if;
  if revoke_link is null or member_user is null or staff is null then return '{"error":"invalid_link"}'; end if;
  if revoke_link then
    update reserve_internal.staff_user_links set revoked_at=statement_timestamp(),revoked_by=actor
      where tenant_id=target and staff_id=staff and user_id=member_user and id=expected_link and revoked_at is null returning id into link;
    if link is null then return '{"error":"link_conflict"}'; end if;
  else
    if expected_link is not null or not exists(select from reserve.memberships where tenant_id=target and user_id=member_user and status='ACTIVE')
      or not exists(select from reserve_internal.staff_members where tenant_id=target and id=staff and status='ACTIVE')
      then return '{"error":"invalid_link"}'; end if;
    insert into reserve_internal.staff_user_links(tenant_id,staff_id,user_id,established_by)
      values(target,staff,member_user,actor) on conflict do nothing returning id into link;
    if link is null then return '{"error":"link_conflict"}'; end if;
  end if;
  return jsonb_build_object('link',link,'revoked',revoke_link);
end $$;

grant execute on function reserve_internal.wall_instants(timestamp,text) to reserve_agenda_reader;
grant select(tenant_id,timezone) on reserve_internal.tenant_business_settings to reserve_agenda_reader;
grant select(tenant_id,id) on reserve_internal.locations to reserve_agenda_reader;
grant select(tenant_id,id,staff_id,location_id,start_ms,service_end_ms,status,confirmation,revision,staff_name,location_name,service_name)
  on reserve_internal.appointments to reserve_agenda_reader;
grant select(tenant_id,appointment_id,customer_id) on reserve_internal.booking_participants to reserve_agenda_reader;
grant select(tenant_id,customer_id,given_name) on reserve_internal.customer_profiles to reserve_agenda_reader;
-- This NOLOGIN reader is reachable only through the scoped projection below.
create policy agenda_zone on reserve_internal.tenant_business_settings for select to reserve_agenda_reader using(true);
create policy agenda_location on reserve_internal.locations for select to reserve_agenda_reader using(true);
create policy agenda_visit on reserve_internal.appointments for select to reserve_agenda_reader using(true);
create policy agenda_participant on reserve_internal.booking_participants for select to reserve_agenda_reader using(true);
create policy agenda_customer on reserve_internal.customer_profiles for select to reserve_agenda_reader using(true);
create index appointments_agenda_order on reserve_internal.appointments(tenant_id,start_ms,id);
create index appointments_own_agenda_order on reserve_internal.appointments(tenant_id,staff_id,start_ms,id);
create index appointments_location_agenda_order on reserve_internal.appointments(tenant_id,location_id,start_ms,id);

create function reserve_internal.today_agenda(target uuid, local_day date, location uuid,
  section text, after_start bigint, after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' set plan_cache_mode=force_custom_plan as $$
declare actor uuid:=reserve_internal.schedule_actor(); zone text; day date; first_ms bigint; last_ms bigint;
  now_ms bigint:=floor(extract(epoch from statement_timestamp())*1000); own_staff uuid;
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
  select timezone into zone from reserve_internal.tenant_business_settings where tenant_id=target;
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
    'staff',p.staff_name,'status',p.status,'confirmation',p.confirmation,'customer',c.given_name))
    order by p.start_ms,p.id),'[]'),(select count(*)>25 from candidates) into items,more
    from page p left join reserve_internal.booking_participants b on b.tenant_id=target and b.appointment_id=p.id
      and (customer_all or (customer_assigned and p.staff_id=own_staff))
    left join reserve_internal.customer_profiles c on c.tenant_id=b.tenant_id and c.customer_id=b.customer_id;
  return jsonb_build_object('day',day,'timezone',zone,'first',first_ms,'until',last_ms,'items',items,'more',more);
end $$;

grant create on schema reserve_internal to reserve_agenda_reader,reserve_staff_link_manager;
alter function reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid) owner to reserve_agenda_reader;
alter function reserve_internal.set_staff_user_link(uuid,uuid,uuid,boolean,uuid) owner to reserve_staff_link_manager;
revoke create on schema reserve_internal from reserve_agenda_reader,reserve_staff_link_manager;
revoke reserve_agenda_reader,reserve_staff_link_manager from postgres;
create function public.reserve_today_agenda(target uuid,local_day date default null,location uuid default null,
  section text default 'agenda',after_start bigint default null,after_id uuid default null)
returns jsonb language sql stable security invoker set search_path='' as $$
  select reserve_internal.today_agenda(target,local_day,location,section,after_start,after_id)
$$;
create function public.reserve_set_staff_user_link(target uuid,staff uuid,member_user uuid,revoke_link boolean,expected_link uuid default null)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select reserve_internal.set_staff_user_link(target,staff,member_user,revoke_link,expected_link)
$$;
revoke all on function public.reserve_today_agenda(uuid,date,uuid,text,bigint,uuid),reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid),
  public.reserve_set_staff_user_link(uuid,uuid,uuid,boolean,uuid),reserve_internal.set_staff_user_link(uuid,uuid,uuid,boolean,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_today_agenda(uuid,date,uuid,text,bigint,uuid),reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid),
  public.reserve_set_staff_user_link(uuid,uuid,uuid,boolean,uuid),reserve_internal.set_staff_user_link(uuid,uuid,uuid,boolean,uuid) to authenticated;
notify pgrst,'reload schema';
commit;
