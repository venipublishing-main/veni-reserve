-- Website candidate following M3.5. "blocked" is the historical name of the instant range.
begin;
grant reserve_schedule_executor to postgres;
alter table reserve_internal.availability_exception_revisions
  add column effect text not null default 'unavailable',
  add constraint exception_effect_subject check (effect='unavailable' or (effect='extra' and staff_id is not null));

-- Unique civil endpoints only. No expansion around a skipped or repeated boundary.
create function reserve_internal.extra_window(day date, zone text, opens integer, closes integer)
returns tstzrange language plpgsql stable security invoker set search_path='' as $$
declare first_at timestamptz; last_at timestamptz;
begin
  select min(t) into first_at from reserve_internal.wall_instants(day + coalesce(opens,0)*interval '1 minute',zone) t
    having count(*)=1;
  select min(t) into last_at from reserve_internal.wall_instants(day + coalesce(closes,1440)*interval '1 minute',zone) t
    having count(*)=1;
  if first_at is null or last_at is null or first_at>=last_at then
    raise exception using errcode='22023',message='Unresolvable extra availability boundary';
  end if;
  return tstzrange(first_at,last_at,'[)');
end $$;

create function reserve_internal.append_exception_revision(target uuid, entry uuid, practitioner uuid, location uuid,
  on_date date, opens integer, closes integer, expected integer, cancel boolean, effect text)
returns jsonb language plpgsql volatile security invoker set search_path='' as $$
declare prior reserve_internal.availability_exception_revisions; zone text; span tstzrange; next_revision integer;
begin
  if not reserve_internal.schedule_access(target,true) then raise insufficient_privilege using message='Exception unavailable'; end if;
  if effect not in ('unavailable','extra') or effect is null or (effect='extra' and practitioner is null)
    or entry is null or num_nonnulls(practitioner,location)<>1 or expected is null or expected not between 0 and 2147483646
    or cancel is null or on_date is null or on_date not between date '0001-01-01' and date '9999-12-31'
    or num_nonnulls(opens,closes)=1 or opens<0 or closes>1440 or opens>=closes
    or (cancel and (expected=0 or opens is not null)) then
    raise exception using errcode='22023',message='Invalid dated exception';
  end if;
  if practitioner is not null then
    zone := reserve_internal.read_practitioner_schedule(target,practitioner,on_date)->>'timezone';
  else
    select coalesce(l.timezone_override,b.timezone) into zone from reserve_internal.locations l
      join reserve_internal.tenant_business_settings b using(tenant_id)
      where l.tenant_id=target and l.id=location and l.status='ACTIVE';
  end if;
  if zone is null then raise insufficient_privilege using message='Exception unavailable'; end if;

  select * into prior from reserve_internal.availability_exception_revisions
    where tenant_id=target and exception_id=entry order by revision desc limit 1;
  if coalesce(prior.revision,0)<>expected or prior.cancelled then
    raise exception using errcode='PT409',message='Exception revision conflict';
  end if;
  if expected>0 then
    if prior.effect<>effect or prior.staff_id is distinct from practitioner or prior.location_id is distinct from location or prior.local_date<>on_date
      then raise exception using errcode='22023',message='Subject and date are immutable'; end if;
    zone := prior.timezone;
  end if;
  if cancel then
    opens := prior.opens; closes := prior.closes; span := prior.blocked;
  else
    if effect='extra' then
      span := reserve_internal.extra_window(on_date,zone,opens,closes);
    else
      span := reserve_internal.exception_window(on_date,zone,opens,closes);
    end if;
  end if;
  insert into reserve_internal.availability_exception_revisions(tenant_id,exception_id,revision,staff_id,location_id,
    local_date,timezone,opens,closes,blocked,effect,cancelled,actor_user_id,actor_membership_id)
  values(target,entry,expected+1,practitioner,location,on_date,zone,opens,closes,span,effect,cancel,
    reserve_internal.schedule_actor(),reserve_internal.current_membership_id(target))
  on conflict (tenant_id,exception_id,revision) do nothing returning revision into next_revision;
  if next_revision is null then raise exception using errcode='PT409',message='Exception revision conflict'; end if;
  return jsonb_build_object('exception_id',entry,'revision',next_revision,'cancelled',cancel);
end $$;


-- Keep the existing negative RPC and its response unchanged. Both writers share the
-- same revision, membership, immutable subject/date/timezone and cancellation checks.
create or replace function reserve_internal.save_dated_exception(target uuid, entry uuid, practitioner uuid, location uuid,
  on_date date, opens integer, closes integer, expected integer, cancel boolean)
returns jsonb language sql volatile security definer set search_path='' as $$
  select reserve_internal.append_exception_revision($1,$2,$3,$4,$5,$6,$7,$8,$9,'unavailable')
$$;
create function reserve_internal.save_extra_availability(target uuid, entry uuid, practitioner uuid,
  on_date date, opens integer, closes integer, expected integer, cancel boolean)
returns jsonb language sql volatile security definer set search_path='' as $$
  select reserve_internal.append_exception_revision($1,$2,$3,null,$4,$5,$6,$7,$8,'extra')
$$;

create or replace function reserve_internal.read_availability_day(target uuid, practitioner uuid, location uuid, on_date date)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare schedule jsonb; envelope tstzrange; exclusions jsonb; extras jsonb;
begin
  if on_date is null or on_date not between date '0001-01-01' and date '9999-12-31' then
    raise exception using errcode='22023',message='Invalid local date';
  end if;
  if not exists(select from reserve_internal.locations where tenant_id=target and id=location and status='ACTIVE')
    then raise insufficient_privilege using message='Location unavailable'; end if;
  schedule := reserve_internal.read_practitioner_schedule(target,practitioner,on_date);
  envelope := reserve_internal.exception_window(on_date,schedule->>'timezone',null,null);
  select coalesce(jsonb_agg(item order by exception_id) filter (where effect='unavailable'),'[]'::jsonb),
    coalesce(jsonb_agg(item || jsonb_build_object('opens',coalesce(opens,0),'closes',coalesce(closes,1440))
      order by exception_id) filter (where effect='extra'),'[]'::jsonb)
    into exclusions,extras
  from (
    select e.effect,e.exception_id,e.opens,e.closes,
      jsonb_build_object('exception_id',e.exception_id,'revision',e.revision,
        'staff_id',e.staff_id,'location_id',e.location_id,'local_date',e.local_date,'timezone',e.timezone,
        'start',extract(epoch from lower(e.blocked))*1000,'end',extract(epoch from upper(e.blocked))*1000) as item
    from reserve_internal.availability_exception_revisions e
    where e.tenant_id=target and (e.staff_id=practitioner or e.location_id=location)
      and e.blocked && envelope and not e.cancelled
      and not exists(select from reserve_internal.availability_exception_revisions newer
        where newer.tenant_id=e.tenant_id and newer.exception_id=e.exception_id and newer.revision>e.revision)
  ) latest;
  return schedule || jsonb_build_object('location_id',location,'exclusions',exclusions,'extra_periods',extras);
end $$;


grant create on schema reserve_internal to reserve_schedule_executor;
alter function reserve_internal.save_extra_availability(uuid,uuid,uuid,date,integer,integer,integer,boolean)
  owner to reserve_schedule_executor;
revoke create on schema reserve_internal from reserve_schedule_executor;
revoke all on function reserve_internal.extra_window(date,text,integer,integer),
  reserve_internal.append_exception_revision(uuid,uuid,uuid,uuid,date,integer,integer,integer,boolean,text)
  from public,anon,authenticated,service_role;
grant execute on function reserve_internal.extra_window(date,text,integer,integer),
  reserve_internal.append_exception_revision(uuid,uuid,uuid,uuid,date,integer,integer,integer,boolean,text)
  to reserve_schedule_executor;

create function public.reserve_save_extra_availability(target uuid, entry uuid, practitioner uuid,
  on_date date, opens integer, closes integer, expected integer, cancel boolean)
returns jsonb language sql volatile security invoker set search_path='' as $$
  select reserve_internal.save_extra_availability($1,$2,$3,$4,$5,$6,$7,$8)
$$;
revoke all on function public.reserve_save_extra_availability(uuid,uuid,uuid,date,integer,integer,integer,boolean),
  reserve_internal.save_extra_availability(uuid,uuid,uuid,date,integer,integer,integer,boolean) from public,anon,authenticated,service_role;
grant execute on function public.reserve_save_extra_availability(uuid,uuid,uuid,date,integer,integer,integer,boolean),
  reserve_internal.save_extra_availability(uuid,uuid,uuid,date,integer,integer,integer,boolean) to authenticated;
revoke reserve_schedule_executor from postgres;
notify pgrst,'reload schema';
commit;
