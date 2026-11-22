-- Website-owned migration candidate after M3.6. Existing tenants inherit no implicit policy.
begin;
grant reserve_settings_executor,reserve_schedule_executor to postgres;

alter table reserve_internal.tenant_business_settings
  add column min_notice_minutes integer check (min_notice_minutes between 0 and 525600),
  add column max_advance_days integer check (max_advance_days between 1 and 3650);
alter table reserve_internal.tenant_business_settings_changes add column booking_defaults jsonb;
grant update(min_notice_minutes,max_advance_days) on reserve_internal.tenant_business_settings to reserve_settings_executor;
grant execute on function reserve_internal.schedule_actor() to reserve_settings_executor;
grant select(min_notice_minutes,max_advance_days) on reserve_internal.tenant_business_settings to reserve_schedule_executor;

create function reserve_internal.read_booking_defaults(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
  if reserve_internal.schedule_actor() is null or not (reserve_internal.tenant_access_enabled(target)
    and reserve_internal.has_capability(target,'tenant.settings_manage')) then
    raise insufficient_privilege using message='Booking settings unavailable';
  end if;
  select jsonb_build_object('revision',s.revision,'min_notice_minutes',s.min_notice_minutes,
    'max_advance_days',s.max_advance_days) into result
    from reserve_internal.tenant_business_settings s where s.tenant_id=target;
  return coalesce(result,jsonb_build_object('revision',0,'min_notice_minutes',null,'max_advance_days',null));
end $$;

create function reserve_internal.save_booking_defaults(target uuid,expected integer,notice integer,horizon integer)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid := reserve_internal.schedule_actor(); stamp timestamptz := statement_timestamp(); rev integer;
begin
  if actor is null or not (reserve_internal.tenant_access_enabled(target)
    and reserve_internal.has_capability(target,'tenant.settings_manage')) then
    raise insufficient_privilege using message='Booking settings unavailable';
  end if;
  if expected is null or expected < 1 or notice not between 0 and 525600 or horizon not between 1 and 3650 then
    raise exception using errcode='22023',message='Invalid booking defaults';
  end if;
  update reserve_internal.tenant_business_settings s set min_notice_minutes=notice,max_advance_days=horizon,
    revision=s.revision+1,updated_at=stamp where s.tenant_id=target and s.revision=expected returning revision into rev;
  if not found then raise sqlstate 'PT409' using message='Booking settings revision conflict'; end if;
  insert into reserve_internal.tenant_business_settings_changes
    (tenant_id,revision,action,occurred_at,actor_user_id,actor_membership_id,booking_defaults)
    values(target,rev,'settings.updated',stamp,actor,reserve_internal.current_membership_id(target),
      jsonb_build_object('min_notice_minutes',notice,'max_advance_days',horizon));
  return jsonb_build_object('revision',rev,'min_notice_minutes',notice,'max_advance_days',horizon);
end $$;
grant create on schema reserve_internal to reserve_settings_executor;
alter function reserve_internal.read_booking_defaults(uuid) owner to reserve_settings_executor;
alter function reserve_internal.save_booking_defaults(uuid,integer,integer,integer) owner to reserve_settings_executor;
revoke create on schema reserve_internal from reserve_settings_executor;

create function public.reserve_read_booking_defaults(target uuid) returns jsonb
language sql stable security invoker set search_path='' as $$select reserve_internal.read_booking_defaults($1)$$;
create function public.reserve_save_booking_defaults(target uuid,expected integer,notice integer,horizon integer) returns jsonb
language sql volatile security invoker set search_path='' as $$select reserve_internal.save_booking_defaults($1,$2,$3,$4)$$;
revoke all on function public.reserve_read_booking_defaults(uuid),reserve_internal.read_booking_defaults(uuid),
  public.reserve_save_booking_defaults(uuid,integer,integer,integer),reserve_internal.save_booking_defaults(uuid,integer,integer,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.reserve_read_booking_defaults(uuid),reserve_internal.read_booking_defaults(uuid),
  public.reserve_save_booking_defaults(uuid,integer,integer,integer),reserve_internal.save_booking_defaults(uuid,integer,integer,integer)
  to authenticated;

create function reserve_internal.booking_evaluation_time() returns timestamptz
language sql stable security invoker set search_path='' as $$select statement_timestamp()$$;

-- Calendar arithmetic uses the original instant before rounding the inclusive notice threshold up to milliseconds.
create function reserve_internal.booking_window(stamp timestamptz,zone text,notice integer,horizon integer)
returns jsonb language sql stable security invoker set search_path='' as $$
  select jsonb_build_object('evaluated_at',ceil(extract(epoch from stamp)*1000),'timezone',zone,
    'min_notice_minutes',notice,'max_advance_days',horizon,
    'earliest',ceil(extract(epoch from stamp)*1000)+notice::bigint*60000,
    'latest',extract(epoch from coalesce(
      (select min(t) - interval '1 minute' from reserve_internal.wall_instants(next_midnight,zone) t),
      (select min(t) from reserve_internal.wall_instants(next_midnight - interval '1 minute',zone) t)
    ))*1000)
  from (select ((stamp at time zone zone)::date + horizon + 1)::timestamp as next_midnight) dates
$$;
revoke all on function reserve_internal.booking_evaluation_time(),reserve_internal.booking_window(timestamptz,text,integer,integer)
  from public,anon,authenticated,service_role;
grant execute on function reserve_internal.booking_evaluation_time(),reserve_internal.booking_window(timestamptz,text,integer,integer)
  to reserve_schedule_executor;

create or replace function reserve_internal.read_service_day(target uuid, service uuid, practitioner uuid,
  location uuid, on_date date, mode text)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare candidate record; identity jsonb;
begin
  if not reserve_internal.schedule_access(target,false) then
    raise insufficient_privilege using message='Service day unavailable';
  end if;
  if mode is null or mode not in ('NAMED','NO_PREFERENCE') or on_date is null
    or on_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Invalid service day';
  end if;

  select s.tenant_id,s.id as service_id,p.id as staff_id,l.id as location_id,
    case
      when s.status <> 'ACTIVE' then 'service_inactive'
      when p.status <> 'ACTIVE' then 'practitioner_inactive'
      when l.status <> 'ACTIVE' then 'location_inactive'
      when not s.online_bookable then 'service_offline'
      when not p.online_bookable then 'practitioner_offline'
      when mode='NAMED' and not p.public_visible then 'practitioner_hidden'
      when mode='NO_PREFERENCE' and not p.no_preference_eligible then 'no_preference_disabled'
      when ss.enabled is null then 'staff_service_unavailable'
      when sl.enabled is null then 'staff_location_unavailable'
      when vl.enabled is null then 'service_location_unavailable'
      when ss.online_bookable_override is false then 'staff_service_offline'
    end as reason,
    coalesce(ss.duration_override_minutes,s.duration_minutes) as duration_minutes,
    coalesce(ss.buffer_before_override_minutes,s.buffer_before_minutes) as buffer_before_minutes,
    coalesce(ss.buffer_after_override_minutes,s.buffer_after_minutes) as buffer_after_minutes,
    s.min_notice_minutes,s.max_advance_days,
    coalesce(s.min_notice_minutes,b.min_notice_minutes) as notice,
    coalesce(s.max_advance_days,b.max_advance_days) as horizon,
    coalesce(l.timezone_override,b.timezone) as location_timezone
    into candidate
    from reserve_internal.services s
    join reserve_internal.staff_members p on p.tenant_id=s.tenant_id and p.id=practitioner
    join reserve_internal.locations l on l.tenant_id=s.tenant_id and l.id=location
    left join reserve_internal.tenant_business_settings b on b.tenant_id=s.tenant_id
    left join reserve_internal.eligibility_links ss on ss.tenant_id=s.tenant_id and ss.kind='STAFF_SERVICE'
      and ss.staff_id=p.id and ss.service_id=s.id and ss.enabled
    left join reserve_internal.eligibility_links sl on sl.tenant_id=s.tenant_id and sl.kind='STAFF_LOCATION'
      and sl.staff_id=p.id and sl.location_id=l.id and sl.enabled
    left join reserve_internal.eligibility_links vl on vl.tenant_id=s.tenant_id and vl.kind='SERVICE_LOCATION'
      and vl.service_id=s.id and vl.location_id=l.id and vl.enabled
    where s.tenant_id=target and s.id=service;
  if not found then raise insufficient_privilege using message='Service day unavailable'; end if;

  identity := jsonb_build_object('tenant_id',candidate.tenant_id,'service_id',candidate.service_id,
    'staff_id',candidate.staff_id,'location_id',candidate.location_id,'date',on_date,'mode',mode);
  if candidate.reason is not null then
    return identity || jsonb_build_object('eligible',false,'reason',candidate.reason);
  end if;
  return reserve_internal.read_availability_day(target,practitioner,location,on_date)
    || identity || jsonb_build_object('eligible',true,'online_bookable',true,
      'duration_minutes',candidate.duration_minutes,'buffer_before_minutes',candidate.buffer_before_minutes,
      'buffer_after_minutes',candidate.buffer_after_minutes,'min_notice_minutes',candidate.min_notice_minutes,
      'max_advance_days',candidate.max_advance_days,
      'booking_window',reserve_internal.booking_window(reserve_internal.booking_evaluation_time(),
        candidate.location_timezone,candidate.notice,candidate.horizon));
end $$;

revoke reserve_settings_executor,reserve_schedule_executor from postgres;
notify pgrst,'reload schema';
commit;
