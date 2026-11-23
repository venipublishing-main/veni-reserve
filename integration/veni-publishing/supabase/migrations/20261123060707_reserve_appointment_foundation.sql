-- Local candidate after M3.7. Website owns the canonical ledger.
begin;
create extension if not exists btree_gist with schema extensions;

create type reserve_internal.appointment_status as enum
  ('SCHEDULED','CHECKED_IN','IN_PROGRESS','COMPLETED','CANCELLED','NO_SHOW');
create type reserve_internal.appointment_confirmation as enum ('NOT_REQUIRED','PENDING','CONFIRMED','DECLINED');
create type reserve_internal.booking_source as enum
  ('PUBLIC_BOOKING','ADMIN','IMPORT','MIGRATION','API_INTEGRATION','RECURRING_SERIES');

create function reserve_internal.consumes_capacity(state reserve_internal.appointment_status)
returns boolean language sql immutable strict set search_path='' as $$
  select state in ('SCHEDULED','CHECKED_IN','IN_PROGRESS')
$$;
create function reserve_internal.appointment_transition(old_state reserve_internal.appointment_status,
  new_state reserve_internal.appointment_status)
returns boolean language sql immutable strict set search_path='' as $$
  select (old_state='SCHEDULED' and new_state in ('CHECKED_IN','COMPLETED','CANCELLED','NO_SHOW'))
    or (old_state='CHECKED_IN' and new_state='IN_PROGRESS')
    or (old_state='IN_PROGRESS' and new_state='COMPLETED')
$$;

create table reserve_internal.appointments (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references reserve.tenants(id),
  booking_ref text not null check (booking_ref ~ '^[A-Z0-9][A-Z0-9-]{3,31}$'),
  staff_id uuid not null,
  service_id uuid not null,
  location_id uuid not null,
  status reserve_internal.appointment_status not null,
  confirmation reserve_internal.appointment_confirmation not null,
  booking_source reserve_internal.booking_source not null,
  action_source reserve_internal.booking_source not null,
  actor_user_id uuid not null,
  revision integer not null check (revision > 0),
  created_at timestamptz not null default statement_timestamp(),
  updated_at timestamptz not null default statement_timestamp(),
  service_name text not null check (length(btrim(service_name)) between 1 and 160),
  staff_name text not null check (length(btrim(staff_name)) between 1 and 160),
  location_name text not null check (length(btrim(location_name)) between 1 and 160),
  practitioner_timezone text not null,
  location_timezone text not null,
  price_minor_units bigint check (price_minor_units >= 0),
  currency text check (currency ~ '^[A-Z]{3}$'),
  check ((price_minor_units is null) = (currency is null)),
  duration_minutes integer not null check (duration_minutes between 1 and 10080),
  buffer_before_minutes integer not null check (buffer_before_minutes between 0 and 1440),
  buffer_after_minutes integer not null check (buffer_after_minutes between 0 and 1440),
  notice_minutes integer not null check (notice_minutes between 0 and 525600),
  horizon_days integer not null check (horizon_days between 1 and 3650),
  grid_minutes integer not null check (grid_minutes between 1 and 1440),
  start_ms bigint not null check (start_ms between -62135596800000 and 253402300799999),
  service_end_ms bigint generated always as (start_ms + duration_minutes * 60000::bigint) stored,
  occupied int8range generated always as (int8range(start_ms - buffer_before_minutes * 60000::bigint,
    start_ms + (duration_minutes + buffer_after_minutes) * 60000::bigint,'[)')) stored,
  unique (tenant_id,id),
  unique (tenant_id,booking_ref),
  foreign key (tenant_id,actor_user_id) references reserve.memberships(tenant_id,user_id),
  foreign key (tenant_id,staff_id) references reserve_internal.staff_members(tenant_id,id),
  foreign key (tenant_id,service_id) references reserve_internal.services(tenant_id,id),
  foreign key (tenant_id,location_id) references reserve_internal.locations(tenant_id,id),
  exclude using gist (tenant_id with =, staff_id with =, occupied with &&)
    where (reserve_internal.consumes_capacity(status))
);
alter table reserve_internal.appointments enable row level security;

create table reserve_internal.appointment_history (
  tenant_id uuid not null,
  appointment_id uuid not null,
  revision integer not null,
  actor_user_id uuid not null,
  action_source reserve_internal.booking_source not null,
  occurred_at timestamptz not null,
  actions text[] not null check (cardinality(actions)>0 and actions <@
    array['created','status','confirmation','rescheduled','reassigned','service','location','rules','cancelled','correction']),
  previous_snapshot jsonb,
  new_snapshot jsonb not null,
  primary key (tenant_id,appointment_id,revision),
  foreign key (tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id),
  foreign key (tenant_id,actor_user_id) references reserve.memberships(tenant_id,user_id),
  check ((revision=1) = (previous_snapshot is null))
);
alter table reserve_internal.appointment_history enable row level security;
create trigger appointment_history_immutable before update or delete or truncate on reserve_internal.appointment_history
  for each statement execute function reserve_internal.reject_mutation();
create trigger appointment_retain before delete or truncate on reserve_internal.appointments
  for each statement execute function reserve_internal.reject_mutation();

-- No writer is granted. Future mutations must compare the expected revision in their WHERE clause.
create function reserve_internal.guard_appointment() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' then
    if new.status<>'SCHEDULED' or new.revision<>1 or new.action_source<>new.booking_source then
      raise exception using errcode='23514',message='Invalid initial appointment';
    end if;
    new.created_at := statement_timestamp();
  else
    if (new.id,new.tenant_id,new.booking_ref,new.created_at,new.booking_source) is distinct from
       (old.id,old.tenant_id,old.booking_ref,old.created_at,old.booking_source)
       or new.revision<>old.revision+1 or not reserve_internal.consumes_capacity(old.status)
       or (new.status<>old.status and not reserve_internal.appointment_transition(old.status,new.status)) then
      raise exception using errcode='23514',message='Invalid appointment revision or transition';
    end if;
  end if;
  if not exists(select from pg_catalog.pg_timezone_names where name=new.practitioner_timezone)
     or not exists(select from pg_catalog.pg_timezone_names where name=new.location_timezone) then
    raise exception using errcode='23514',message='Invalid appointment timezone';
  end if;
  new.updated_at := statement_timestamp();
  return new;
end $$;
create trigger appointment_guard before insert or update on reserve_internal.appointments
  for each row execute function reserve_internal.guard_appointment();

-- Capture the typed row after generated boundaries are available. No arbitrary metadata input.
create function reserve_internal.journal_appointment() returns trigger
language plpgsql security invoker set search_path='' as $$
declare changes text[];
begin
  if tg_op='INSERT' then changes := array['created'];
  else
    changes := array_remove(array[
      case when old.status<>new.status then 'status' end,
      case when new.status='CANCELLED' then 'cancelled' end,
      case when old.confirmation<>new.confirmation then 'confirmation' end,
      case when old.start_ms<>new.start_ms then 'rescheduled' end,
      case when old.staff_id<>new.staff_id then 'reassigned' end,
      case when old.service_id<>new.service_id then 'service' end,
      case when old.location_id<>new.location_id then 'location' end,
      case when (old.service_name,old.location_name,old.staff_name,old.duration_minutes,old.buffer_before_minutes,
        old.buffer_after_minutes,old.price_minor_units,old.currency,old.notice_minutes,old.horizon_days,
        old.grid_minutes,old.location_timezone,old.practitioner_timezone) is distinct from
        (new.service_name,new.location_name,new.staff_name,new.duration_minutes,new.buffer_before_minutes,
        new.buffer_after_minutes,new.price_minor_units,new.currency,new.notice_minutes,new.horizon_days,
        new.grid_minutes,new.location_timezone,new.practitioner_timezone) then 'rules' end
    ],null);
  end if;
  insert into reserve_internal.appointment_history
    (tenant_id,appointment_id,revision,actor_user_id,action_source,occurred_at,actions,previous_snapshot,new_snapshot)
    values(new.tenant_id,new.id,new.revision,new.actor_user_id,new.action_source,new.updated_at,changes,
      case when tg_op='UPDATE' then to_jsonb(old) end,to_jsonb(new));
  return null;
end $$;
create trigger appointment_journal after insert or update on reserve_internal.appointments
  for each row execute function reserve_internal.journal_appointment();

revoke all on reserve_internal.appointments,reserve_internal.appointment_history from public,anon,authenticated,service_role;
revoke all on function reserve_internal.guard_appointment(),reserve_internal.journal_appointment(),
  reserve_internal.consumes_capacity(reserve_internal.appointment_status),
  reserve_internal.appointment_transition(reserve_internal.appointment_status,reserve_internal.appointment_status)
  from public,anon,authenticated,service_role;

grant execute on function reserve_internal.consumes_capacity(reserve_internal.appointment_status) to reserve_schedule_executor;
grant select(tenant_id,staff_id,status,occupied) on reserve_internal.appointments to reserve_schedule_executor;
create policy appointment_occupancy_read on reserve_internal.appointments for select to reserve_schedule_executor
  using (reserve_internal.schedule_access(tenant_id,false));

create function reserve_internal.read_appointment_occupancy(target uuid,practitioner uuid,from_ms bigint,until_ms bigint)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare spans jsonb;
begin
  if not reserve_internal.schedule_access(target,false) or not exists(select from reserve_internal.staff_members
    where tenant_id=target and id=practitioner and status='ACTIVE') then
    raise insufficient_privilege using message='Occupancy unavailable';
  end if;
  if from_ms is null or until_ms is null or from_ms < -62135596800000 or until_ms > 253402300799999
    or from_ms>=until_ms or until_ms::numeric-from_ms>14::bigint*86400000 then
    raise exception using errcode='22023',message='Invalid occupancy window';
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('start',lower(occupied),'end',upper(occupied))
    order by lower(occupied)), '[]'::jsonb) into spans from reserve_internal.appointments
    where tenant_id=target and staff_id=practitioner and reserve_internal.consumes_capacity(status)
    and occupied && int8range(from_ms,until_ms,'[)');
  return jsonb_build_object('tenant_id',target,'staff_id',practitioner,'from_ms',from_ms,'until_ms',until_ms,
    'observed_ms',floor(extract(epoch from reserve_internal.booking_evaluation_time())*1000)::bigint,
    'count',jsonb_array_length(spans),'intervals',spans);
end $$;

grant reserve_schedule_executor to postgres;
grant create on schema reserve_internal to reserve_schedule_executor;
alter function reserve_internal.read_appointment_occupancy(uuid,uuid,bigint,bigint) owner to reserve_schedule_executor;
revoke create on schema reserve_internal from reserve_schedule_executor;
revoke reserve_schedule_executor from postgres;
create function public.reserve_read_appointment_occupancy(target uuid,practitioner uuid,from_ms bigint,until_ms bigint)
returns jsonb language sql stable security invoker set search_path='' as $$
  select reserve_internal.read_appointment_occupancy($1,$2,$3,$4)
$$;
revoke all on function public.reserve_read_appointment_occupancy(uuid,uuid,bigint,bigint),
  reserve_internal.read_appointment_occupancy(uuid,uuid,bigint,bigint) from public,anon,authenticated,service_role;
grant execute on function public.reserve_read_appointment_occupancy(uuid,uuid,bigint,bigint),
  reserve_internal.read_appointment_occupancy(uuid,uuid,bigint,bigint) to authenticated;
notify pgrst,'reload schema';
commit;
