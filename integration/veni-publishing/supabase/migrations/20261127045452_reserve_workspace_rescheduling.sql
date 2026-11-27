-- Website-owned forward candidate after the accepted 42 versions.
begin;
grant reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_lifecycle_executor;

create or replace function reserve_internal.reschedule_operator_appointment(target uuid, booking uuid, expected integer,
  request_key uuid, service uuid, location uuid, start_ms bigint, selection text, practitioner uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read') then
    raise exception using errcode='PT403', message='unauthorized';
  end if;
  return reserve_internal.change_appointment(target,booking,expected,request_key,'rescheduled',
    service,location,start_ms,selection,practitioner,null);
end $$;

grant reserve_workspace_reader to postgres;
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
      'capabilities', coalesce((select jsonb_agg(code order by code) from unnest(array[
        'tenant.read','tenant.settings_manage','calendar.read_all','calendar.read_own','appointments.read_all',
        'appointments.read_own','appointments.update_all','appointments.cancel_all','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.manage_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;

revoke reserve_workspace_reader from postgres;

-- Check even when a larger duration or buffer would make every proposed time unavailable.
grant select(duration_minutes,buffer_before_minutes,buffer_after_minutes) on reserve_internal.services to reserve_lifecycle_executor;
grant select(duration_override_minutes,buffer_before_override_minutes,buffer_after_override_minutes) on reserve_internal.eligibility_links to reserve_lifecycle_executor;
create function reserve_internal.check_move_terms(a reserve_internal.appointments) returns void
language plpgsql stable security invoker set search_path='' as $$
declare changed boolean;
begin
  select row(coalesce(e.price_override_minor_units,s.price_minor_units),
             case when coalesce(e.price_override_minor_units,s.price_minor_units) is not null then coalesce(s.currency_override,b.default_currency) end,
             coalesce(e.duration_override_minutes,s.duration_minutes),coalesce(e.buffer_before_override_minutes,s.buffer_before_minutes),
             coalesce(e.buffer_after_override_minutes,s.buffer_after_minutes))
    is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes)
    into changed from reserve_internal.services s join reserve_internal.tenant_business_settings b using(tenant_id)
    join reserve_internal.eligibility_links e on e.tenant_id=s.tenant_id and e.service_id=s.id and e.staff_id=a.staff_id
      and e.kind='STAFF_SERVICE' and e.enabled where s.tenant_id=a.tenant_id and s.id=a.service_id;
  if changed then raise exception using errcode='PT409',message='terms_changed'; end if;
end $$;
revoke all on function reserve_internal.check_move_terms(reserve_internal.appointments) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.check_move_terms(reserve_internal.appointments) to reserve_lifecycle_executor;

-- Only these operational fields may leave the resolver. Prices never enter the review digest.
create function reserve_internal.move_display(s jsonb) returns jsonb
language sql immutable strict security invoker set search_path='' as $$
  select jsonb_object_agg(key,value) from jsonb_each(s) where key in (
    'service_name','staff_name','location_name','practitioner_timezone','location_timezone',
    'duration_minutes','buffer_before_minutes','buffer_after_minutes','notice_minutes','horizon_days','grid_minutes')
$$;
create function reserve_internal.move_digest(target uuid,booking uuid,expected integer,day date,zone text,display jsonb,bucket bigint)
returns text language sql stable strict security invoker set search_path='' as $$
  select encode(sha256(convert_to(jsonb_build_array(1,target,booking,expected,to_char(day,'YYYY-MM-DD'),zone,display,bucket)::text,'UTF8')),'hex')
$$;
create function reserve_internal.require_move_authority(target uuid) returns void
language plpgsql stable security invoker set search_path='' as $$
begin
  if not (reserve_internal.has_capability(target,'tenant.read') and
    reserve_internal.appointment_authority(target,'appointments.read_all') and
    reserve_internal.appointment_authority(target,'appointments.update_all')) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
end $$;
revoke all on function reserve_internal.move_display(jsonb),
  reserve_internal.move_digest(uuid,uuid,integer,date,text,jsonb,bigint),reserve_internal.require_move_authority(uuid)
  from public,anon,authenticated,service_role;
grant execute on function reserve_internal.move_display(jsonb),
  reserve_internal.move_digest(uuid,uuid,integer,date,text,jsonb,bigint),reserve_internal.require_move_authority(uuid)
  to reserve_lifecycle_executor;

create function reserve_internal.appointment_move_day(target uuid,booking uuid,expected integer,on_date date)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
  a reserve_internal.appointments; assignment reserve_internal.booking_assignment; d jsonb;
  zone text; business_zone text; day date; grid integer; starts bigint[]; display jsonb; stamp text;
  bucket bigint := floor(extract(epoch from reserve_internal.booking_evaluation_time())/180);
begin
  perform reserve_internal.require_move_authority(target);
  if not (reserve_internal.has_capability(target,'availability.read_all') or reserve_internal.has_capability(target,'availability.manage_all')) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  select * into a from reserve_internal.appointments where tenant_id=target and id=booking;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if a.revision is distinct from expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
  if a.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  zone := reserve_internal.read_practitioner_schedule(target,a.staff_id,null)->>'timezone';
  day := coalesce(on_date,(to_timestamp(a.start_ms/1000.0) at time zone zone)::date);
  if day is null or day not between date '1900-01-01' and date '2100-12-31' then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  perform reserve_internal.check_move_terms(a);
  d := reserve_internal.read_service_day(target,a.service_id,a.staff_id,a.location_id,day,'NAMED');
  if (d->>'eligible')::boolean is distinct from true then raise exception using errcode='PT409',message='ineligible'; end if;
  select p.grid_minutes into grid from reserve_internal.operator_booking_policies p
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    where p.tenant_id=target and p.staff_id=a.staff_id and l.location_id=a.location_id and s.service_id=a.service_id
    and not(p.external_busy_required or l.capacity_required or l.hours_required or s.resources_required);
  if grid is null or d#>>'{booking_window,earliest}' is null or d#>>'{booking_window,latest}' is null then
    raise exception using errcode='PT409',message='required_source_unavailable';
  end if;
  -- Enumerate M3 grid anchors in their own civil time. Its canonical minute predicate
  -- checks DST, buffered working coverage and the booking window for each candidate.
  with periods as (
    select day as dt, zone as tz, p from jsonb_array_elements(d->'periods') p
    union all
    select (p->>'local_date')::date,p->>'timezone',p from jsonb_array_elements(d->'extra_periods') p
  ), candidates as materialized (
    select distinct (extract(epoch from ((dt + n*interval '1 minute') at time zone tz))*1000)::bigint as ms
    from periods cross join lateral generate_series((p->>'opens')::int,(p->>'closes')::int-1,grid) n
  )
  select coalesce(array_agg(ms order by ms),'{}') into starts from candidates
    where ms<>a.start_ms and reserve_internal.booking_minute_reason(d,ms,grid) is null
    and not exists(select from reserve_internal.appointments busy where busy.tenant_id=target and busy.staff_id=a.staff_id
      and busy.id<>a.id and reserve_internal.consumes_capacity(busy.status) and busy.occupied && int8range(
        ms-(d->>'buffer_before_minutes')::bigint*60000,
        ms+((d->>'duration_minutes')::bigint+(d->>'buffer_after_minutes')::bigint)*60000,'[)'));
  if cardinality(starts)>0 then
    assignment := reserve_internal.resolve_booking_assignment(target,a.service_id,a.location_id,starts[1],'NAMED',a.staff_id,a.id);
    if row(assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,assignment.buffer_after_minutes)
       is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes) then
      raise exception using errcode='PT409',message='terms_changed';
    end if;
    display := reserve_internal.move_display(to_jsonb(assignment));
    stamp := reserve_internal.move_digest(target,booking,expected,day,business_zone,display,bucket);
  end if;
  return jsonb_build_object('date',day,'timezone',zone,'business_timezone',business_zone,'revision',a.revision,
    'service',a.service_id,'practitioner',a.staff_id,'location',a.location_id,'starts',starts,'review',stamp,
    'original',reserve_internal.move_display(to_jsonb(a)),'proposed',display);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create function reserve_internal.move_scheduled_appointment(target uuid,booking uuid,expected integer,request_key uuid,
  service uuid,location uuid,practitioner uuid,start_ms bigint,review text,receipt_only boolean) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare
  a reserve_internal.appointments; moved reserve_internal.appointments; prior jsonb; receipt jsonb;
  day date; zone text; display jsonb; bucket bigint;
begin
  perform reserve_internal.require_move_authority(target);
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(booking,expected,request_key,service,location,practitioner,start_ms,review,receipt_only)<>9
     or expected<1 or start_ms%60000<>0 or start_ms not between 0 and 253402127999999 or review !~ '^[0-9a-f]{64}$' then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  select r.fingerprint into prior from reserve_internal.appointment_mutation_receipts r where r.tenant_id=target
    and r.actor_user_id=reserve_internal.schedule_actor() and r.operation='rescheduled' and r.request_key=move_scheduled_appointment.request_key;
  if found then
    if prior<>jsonb_build_array(1,booking,expected,service,location,start_ms,'NAMED'::text,practitioner,review) then
      raise exception using errcode='PT409',message='idempotency_conflict';
    end if;
  elsif receipt_only then return '{"recorded":false}';
  else
    if not (reserve_internal.has_capability(target,'availability.read_all') or reserve_internal.has_capability(target,'availability.manage_all')) then
      raise exception using errcode='PT403',message='unauthorized';
    end if;
    select * into a from reserve_internal.appointments where tenant_id=target and id=booking;
    if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
    if a.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
    if a.status<>'SCHEDULED' then raise exception using errcode='PT409',message='invalid_state'; end if;
    if row(a.service_id,a.location_id,a.staff_id)<>row(service,location,practitioner) then raise exception using errcode='PT409',message='assignment_changed'; end if;
    perform reserve_internal.check_move_terms(a);
    if a.start_ms=start_ms then raise exception using errcode='PT409',message='no_change'; end if;
  end if;
  -- M4 replays the actor-scoped full fingerprint first, otherwise takes its
  -- tenant fence and locks, re-resolves the assignment and moves the buffered range.
  receipt := reserve_internal.change_appointment(target,booking,expected,request_key,'rescheduled',service,location,start_ms,'NAMED',practitioner,review);
  if prior is null then
    select * into strict moved from reserve_internal.appointments where tenant_id=target and id=booking;
    if row(moved.price_minor_units,moved.currency,moved.duration_minutes,moved.buffer_before_minutes,moved.buffer_after_minutes)
       is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes) then
      raise exception using errcode='PT409',message='terms_changed';
    end if;
    day := (to_timestamp(start_ms/1000.0) at time zone moved.practitioner_timezone)::date;
    select timezone into strict zone from reserve_internal.tenant_business_settings where tenant_id=target;
    display := reserve_internal.move_display(to_jsonb(moved));
    bucket := floor(extract(epoch from reserve_internal.booking_evaluation_time())/180);
    if review not in (reserve_internal.move_digest(target,booking,expected,day,zone,display,bucket),
                      reserve_internal.move_digest(target,booking,expected,day,zone,display,bucket-1)) then
      raise exception using errcode='PT409',message='preview_changed';
    end if;
  end if;
  return receipt || jsonb_build_object('start_ms',start_ms,'service',service,'location',location,'practitioner',practitioner,'review',review);
end $$;

alter function reserve_internal.appointment_move_day(uuid,uuid,integer,date) owner to reserve_lifecycle_executor;
create function public.reserve_appointment_move_day(target uuid,booking uuid,expected integer,on_date date) returns jsonb
language sql volatile security invoker set search_path=''  as $$
  select reserve_internal.appointment_move_day($1,$2,$3,$4)
$$;
revoke all on function public.reserve_appointment_move_day(uuid,uuid,integer,date),reserve_internal.appointment_move_day(uuid,uuid,integer,date) from public,anon,authenticated,service_role;
grant execute on function public.reserve_appointment_move_day(uuid,uuid,integer,date),reserve_internal.appointment_move_day(uuid,uuid,integer,date) to authenticated;

alter function reserve_internal.move_scheduled_appointment(uuid,uuid,integer,uuid,uuid,uuid,uuid,bigint,text,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_move_scheduled_appointment(target uuid,booking uuid,expected integer,request_key uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,review text,receipt_only boolean) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.move_scheduled_appointment($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
$$;
revoke all on function public.reserve_move_scheduled_appointment(uuid,uuid,integer,uuid,uuid,uuid,uuid,bigint,text,boolean),reserve_internal.move_scheduled_appointment(uuid,uuid,integer,uuid,uuid,uuid,uuid,bigint,text,boolean) from public,anon,authenticated,service_role;
grant execute on function public.reserve_move_scheduled_appointment(uuid,uuid,integer,uuid,uuid,uuid,uuid,bigint,text,boolean),reserve_internal.move_scheduled_appointment(uuid,uuid,integer,uuid,uuid,uuid,uuid,bigint,text,boolean) to authenticated;
revoke create on schema reserve_internal from reserve_lifecycle_executor;
revoke reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
