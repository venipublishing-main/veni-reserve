-- Website-owned forward candidate after the 46-version integrated ledger.
begin;
grant reserve_booking_executor,reserve_lifecycle_executor,reserve_workspace_reader to postgres;
grant create on schema reserve_internal to reserve_booking_executor;

create or replace function reserve_internal.operator_can_book(target uuid) returns boolean
language sql stable security invoker set search_path='' as $$
  select reserve_internal.schedule_actor() is not null and exists(select from reserve.tenants where id=target and status='ACTIVE')
    and reserve_internal.current_membership_id(target) is not null and reserve_internal.has_capability(target,'tenant.read')
    and reserve_internal.has_capability(target,'appointments.create')
$$;

-- A keyed proof hides low-entropy commercial values. No client can read or rotate this local-to-database secret.
create table reserve_internal.creation_offer_key (
  singleton boolean primary key check(singleton), secret bytea not null check(octet_length(secret)=32)
);
alter table reserve_internal.creation_offer_key enable row level security;
revoke all on reserve_internal.creation_offer_key from public,anon,authenticated,service_role;
insert into reserve_internal.creation_offer_key values(true,extensions.gen_random_bytes(32));
grant select(secret) on reserve_internal.creation_offer_key to reserve_booking_executor;
create policy creation_key_read on reserve_internal.creation_offer_key for select to reserve_booking_executor using(true);
grant usage on schema extensions to reserve_booking_executor;

-- Catalogue projections disclose an operational location label through tenant.read plus services.read.
create function reserve_internal.require_creation_selection(target uuid) returns void
language plpgsql stable security invoker set search_path='' as $$
begin
  if not (reserve_internal.operator_can_book(target)
    and reserve_internal.has_capability(target,'customers.read_all') and reserve_internal.has_capability(target,'services.read')
    and reserve_internal.has_capability(target,'staff.read') and (reserve_internal.has_capability(target,'availability.read_all')
      or reserve_internal.has_capability(target,'availability.manage_all'))) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
end $$;

grant select(tenant_id,customer_id,given_name,surname,email,telephone) on reserve_internal.customer_profiles to reserve_booking_executor;
create policy creation_profile_read on reserve_internal.customer_profiles for select to reserve_booking_executor
  using(reserve_internal.operator_can_book(tenant_id) and reserve_internal.has_capability(tenant_id,'customers.read_all'));
grant select(tenant_id,id,published_revision,archived) on reserve_internal.booking_form_items to reserve_booking_executor;
grant select(tenant_id,item_id,revision,required,service_id,location_id) on reserve_internal.booking_form_revisions to reserve_booking_executor;
create policy creation_evidence_items on reserve_internal.booking_form_items for select to reserve_booking_executor using(reserve_internal.operator_can_book(tenant_id));
create policy creation_evidence_revisions on reserve_internal.booking_form_revisions for select to reserve_booking_executor using(reserve_internal.operator_can_book(tenant_id));

create function reserve_internal.creation_subject(target uuid,customer uuid,service uuid,location uuid) returns text
language plpgsql stable security invoker set search_path='' as $$
declare label text;
begin
  perform reserve_internal.require_creation_selection(target);
  select p.given_name||' '||p.surname into label from reserve_internal.customer_profiles p where p.tenant_id=target and p.customer_id=customer;
  if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  if exists(select from reserve_internal.booking_form_items i join reserve_internal.booking_form_revisions r
    on (r.tenant_id,r.item_id,r.revision)=(i.tenant_id,i.id,i.published_revision)
    where i.tenant_id=target and not i.archived and r.required and (r.service_id is null or r.service_id=service)
    and (r.location_id is null or r.location_id=location)) then
    raise exception using errcode='PT409',message='evidence_required';
  end if;
  return label;
end $$;

create function reserve_internal.creation_customers(target uuid,search text,after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare needle text:=lower(btrim(search));
begin
  if not (reserve_internal.operator_can_book(target) and reserve_internal.has_capability(target,'customers.read_all')) then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if needle is null or length(needle) not between 2 and 160 then raise exception using errcode='PT400',message='invalid_input'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(matches) order by id),'[]') from (
    select p.customer_id id,p.given_name||' '||p.surname label,
      case when p.telephone is not null then right(p.telephone,4) end phone_suffix
    from reserve_internal.customer_profiles p where p.tenant_id=target and (after_id is null or p.customer_id>after_id)
    and needle in (lower(p.given_name||' '||p.surname), lower(p.email),p.telephone,p.customer_id::text)
    order by p.customer_id limit 10) matches);
end $$;

grant select(status,online_bookable) on reserve_internal.services to reserve_booking_executor;
grant select(status,online_bookable,public_visible) on reserve_internal.staff_members to reserve_booking_executor;
grant select(status) on reserve_internal.locations to reserve_booking_executor;
grant select(location_id,online_bookable_override) on reserve_internal.eligibility_links to reserve_booking_executor;

create function reserve_internal.creation_choices(target uuid,service uuid,location uuid,after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform reserve_internal.require_creation_selection(target);
  if location is not null and service is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(choices) order by id),'[]') from (
    select distinct case when service is null then s.id when location is null then l.id else p.id end id,
      case when service is null then s.name when location is null then l.name else coalesce(p.public_display_name,p.name) end label
    from reserve_internal.services s
    join reserve_internal.eligibility_links ss on ss.tenant_id=s.tenant_id and ss.service_id=s.id and ss.kind='STAFF_SERVICE' and ss.enabled and ss.online_bookable_override is distinct from false
    join reserve_internal.staff_members p on (p.tenant_id,p.id)=(ss.tenant_id,ss.staff_id)
    join reserve_internal.eligibility_links sl on sl.tenant_id=p.tenant_id and sl.staff_id=p.id and sl.kind='STAFF_LOCATION' and sl.enabled
    join reserve_internal.locations l on (l.tenant_id,l.id)=(sl.tenant_id,sl.location_id)
    join reserve_internal.eligibility_links vl on vl.tenant_id=l.tenant_id and vl.location_id=l.id and vl.service_id=s.id and vl.kind='SERVICE_LOCATION' and vl.enabled
    where s.tenant_id=target and s.status='ACTIVE' and s.online_bookable and p.status='ACTIVE' and p.online_bookable and p.public_visible
      and l.status='ACTIVE' and (service is null or s.id=service) and (location is null or l.id=location)
      and (after_id is null or (case when service is null then s.id when location is null then l.id else p.id end)>after_id)
    order by id limit 30) choices);
end $$;

create function reserve_internal.named_grid_starts(target uuid,person uuid,day date,zone text,grid integer,d jsonb,omit_booking uuid,omit_start bigint)
returns bigint[] language sql stable security invoker set search_path='' as $$
with periods as (
    select day as dt, zone as tz, p from jsonb_array_elements(d->'periods') p
    union all
    select (p->>'local_date')::date,p->>'timezone',p from jsonb_array_elements(d->'extra_periods') p
  ), candidates as materialized (
    select distinct (extract(epoch from ((dt + n*interval '1 minute') at time zone tz))*1000)::bigint as ms
    from periods cross join lateral generate_series((p->>'opens')::int,(p->>'closes')::int-1,grid) n
  )
  select coalesce(array_agg(ms order by ms),'{}') from candidates
    where ms is distinct from omit_start and reserve_internal.booking_minute_reason(d,ms,grid) is null
    and not exists(select from reserve_internal.appointments busy where busy.tenant_id=target and busy.staff_id=person
      and busy.id is distinct from omit_booking and reserve_internal.consumes_capacity(busy.status) and busy.occupied && int8range(
        ms-(d->>'buffer_before_minutes')::bigint*60000,
        ms+((d->>'duration_minutes')::bigint+(d->>'buffer_after_minutes')::bigint)*60000,'[)'))
$$;

create or replace function reserve_internal.named_preview_projection(target uuid,booking uuid,expected integer,on_date date,destination uuid)
returns jsonb language plpgsql stable security invoker set search_path='' as $$
declare
  a reserve_internal.appointments; terms reserve_internal.appointments; person uuid; assignment reserve_internal.booking_assignment; d jsonb;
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
  person := coalesce(destination,a.staff_id);
  if person<>a.staff_id and not reserve_internal.has_capability(target,'staff.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  zone := reserve_internal.read_practitioner_schedule(target,person,null)->>'timezone';
  day := coalesce(on_date,(to_timestamp(a.start_ms/1000.0) at time zone zone)::date);
  if day is null or day not between date '1900-01-01' and date '2100-12-31' then
    raise exception using errcode='PT400',message='invalid_input';
  end if;
  d := reserve_internal.read_service_day(target,a.service_id,person,a.location_id,day,'NAMED');
  if (d->>'eligible')::boolean is distinct from true then raise exception using errcode='PT409',message='ineligible'; end if;
  terms := a;
  terms.staff_id := person;
  perform reserve_internal.check_move_terms(terms);
  select p.grid_minutes into grid from reserve_internal.operator_booking_policies p
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    where p.tenant_id=target and p.staff_id=person and l.location_id=a.location_id and s.service_id=a.service_id
    and not(p.external_busy_required or l.capacity_required or l.hours_required or s.resources_required);
  if grid is null or d#>>'{booking_window,earliest}' is null or d#>>'{booking_window,latest}' is null then
    raise exception using errcode='PT409',message='required_source_unavailable';
  end if;
  -- Enumerate M3 grid anchors in their own civil time. Its canonical minute predicate
  -- checks DST, buffered working coverage and the booking window for each candidate.
  starts:=reserve_internal.named_grid_starts(target,person,day,zone,grid,d,a.id,case when person=a.staff_id then a.start_ms end);
  if cardinality(starts)>0 then
    assignment := reserve_internal.booking_assignment_snapshot(target,a.service_id,a.location_id,person,starts[1],d,
      d#>>'{booking_window,timezone}',grid);
    if row(assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,assignment.buffer_after_minutes)
       is distinct from row(a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes) then
      raise exception using errcode='PT409',message='terms_changed';
    end if;
    display := reserve_internal.move_display(to_jsonb(assignment));
    stamp := reserve_internal.move_digest(target,booking,expected,day,business_zone,jsonb_build_array(a.service_id,a.location_id,person,display),bucket);
  end if;
  return jsonb_build_object('date',day,'timezone',zone,'business_timezone',business_zone,'revision',a.revision,
    'service',a.service_id,'practitioner',person,'location',a.location_id,'starts',starts,'review',stamp,
    'original',reserve_internal.move_display(to_jsonb(a)),'proposed',display);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create function reserve_internal.creation_day(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,on_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare d jsonb; grid integer; starts bigint[];
begin
  perform reserve_internal.creation_subject(target,customer,service,location);
  if on_date is null or on_date not between date '1900-01-01' and date '2100-12-31' then
    raise exception using errcode='PT400',message='invalid_input'; end if;
  d:=reserve_internal.read_service_day(target,service,practitioner,location,on_date,'NAMED');
  if (d->>'eligible')::boolean is distinct from true then raise exception using errcode='PT409',message='ineligible'; end if;
  select p.grid_minutes into grid from reserve_internal.operator_booking_policies p
    join reserve_internal.operator_booking_locations l using(tenant_id)
    join reserve_internal.operator_booking_services s using(tenant_id,location_id)
    join reserve_internal.operator_booking_gates g using(tenant_id)
    where p.tenant_id=target and p.staff_id=practitioner and l.location_id=location and s.service_id=service
    and not(p.external_busy_required or l.capacity_required or l.hours_required or s.resources_required);
  if grid is null or d#>>'{booking_window,earliest}' is null or d#>>'{booking_window,latest}' is null then
    raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  starts:=reserve_internal.named_grid_starts(target,practitioner,on_date,d->>'timezone',grid,d,null,null);
  return jsonb_build_object('starts',starts,'timezone',d->>'timezone','date',on_date);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create function reserve_internal.creation_stamp(target uuid,customer uuid,label text,a reserve_internal.booking_assignment,business_zone text,issued bigint)
returns text language sql stable strict security invoker set search_path='' as $$
  select issued::text||'.'||encode(extensions.hmac(convert_to(jsonb_build_array(1,reserve_internal.schedule_actor(),target,customer,label,to_jsonb(a),business_zone,issued)::text,'UTF8'),secret,'sha256'),'hex')
  from reserve_internal.creation_offer_key
$$;

create function reserve_internal.creation_review(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare a reserve_internal.booking_assignment; label text; business_zone text; issued bigint:=floor(extract(epoch from reserve_internal.operator_commit_time()));
begin
  label:=reserve_internal.creation_subject(target,customer,service,location);
  if start_ms is null or start_ms%60000<>0 or start_ms not between 0 and 253402127999999 then
    raise exception using errcode='PT400',message='invalid_input'; end if;
  a:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,'NAMED',practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  return jsonb_build_object('customer_name',label,'service_name',a.service_name,'location_name',a.location_name,'staff_name',a.staff_name,
    'business_timezone',business_zone,'location_timezone',a.location_timezone,'practitioner_timezone',a.practitioner_timezone,
    'duration_minutes',a.duration_minutes,'buffer_before_minutes',a.buffer_before_minutes,'buffer_after_minutes',a.buffer_after_minutes,
    'notice_minutes',a.notice_minutes,'horizon_days',a.horizon_days,'grid_minutes',a.grid_minutes,
    'start_ms',start_ms,'review',reserve_internal.creation_stamp(target,customer,label,a,business_zone,issued));
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;

create function reserve_internal.create_booking_decision(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid, review text, receipt_only boolean) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; assignment reserve_internal.booking_assignment;
  result jsonb; generation_at_commit bigint; issued bigint; now_seconds bigint; label text; business_zone text;
begin
  if not reserve_internal.operator_can_book(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(service,location,start_ms,selection,customer,request_key)<>6 or start_ms%60000<>0
    or start_ms not between 0 and 253402127999999 or selection not in ('NAMED','NO_PREFERENCE')
    or ((selection='NAMED')<>(practitioner is not null)) then raise exception using errcode='PT400',message='invalid_input'; end if;
  fingerprint:=jsonb_build_array(1,service,location,start_ms,selection,practitioner,customer);
  if review is not null then
    if selection<>'NAMED' or review !~ '^[0-9]{1,12}[.][0-9a-f]{64}$' then raise exception using errcode='PT400',message='invalid_input'; end if;
    fingerprint:=jsonb_build_array(2,service,location,start_ms,selection,practitioner,customer,review);
  end if;
  select * into prior from reserve_internal.operator_booking_requests r where r.tenant_id=target and r.actor_user_id=actor
    and r.request_key=create_booking_decision.request_key;
  if found then
    if prior.fingerprint<>fingerprint then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
    result:=reserve_internal.initial_booking_result(target,prior.appointment_id);
    if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    return result;
  end if;
  if review is null then raise exception using errcode='PT409',message='reviewed_creation_required'; end if;
  if receipt_only is true then return jsonb_build_object('recorded',false); end if;
  if receipt_only is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  label:=reserve_internal.creation_subject(target,customer,service,location);
  -- Shared with all relevant catalogue/schedule writers. A changed fence after snapshot
  -- acquisition yields 40001. Only successful new requests retain this update.
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target returning generation into generation_at_commit;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  insert into reserve_internal.operator_booking_requests values(target,actor,request_key,reserve_internal.current_membership_id(target),generation_at_commit,fingerprint,booking);

  if not exists(select from reserve_internal.customers c where c.tenant_id=target and c.id=customer)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  assignment:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,selection,practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  issued:=split_part(review,'.',1)::bigint;
  now_seconds:=floor(extract(epoch from reserve_internal.operator_commit_time()));
  if issued>now_seconds or now_seconds-issued>600 or
    review is distinct from reserve_internal.creation_stamp(target,customer,label,assignment,business_zone,issued) then
    raise exception using errcode='PT409',message='offer_changed';
  end if;
  ref:='VR-'||upper(substr(replace(booking::text,'-',''),1,20));
  insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,
    booking_source,action_source,actor_user_id,revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,
    price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    values(booking,target,ref,assignment.staff_id,service,location,'SCHEDULED','NOT_REQUIRED','ADMIN','ADMIN',actor,1,
      assignment.service_name,assignment.staff_name,assignment.location_name,assignment.practitioner_timezone,assignment.location_timezone,
      assignment.price_minor_units,assignment.currency,assignment.duration_minutes,assignment.buffer_before_minutes,
      assignment.buffer_after_minutes,assignment.notice_minutes,assignment.horizon_days,assignment.grid_minutes,start_ms);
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

create or replace function reserve_internal.create_operator_appointment(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
begin
  return reserve_internal.create_booking_decision(target,service,location,start_ms,selection,practitioner,customer,request_key,null,true);
end $$;

create function reserve_internal.commit_creation(target uuid,service uuid,location uuid,start_ms bigint,practitioner uuid,customer uuid,request_key uuid,review text,receipt_only boolean)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if review is null or receipt_only is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  return reserve_internal.create_booking_decision(target,service,location,start_ms,'NAMED',practitioner,customer,request_key,review,receipt_only);
end $$;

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
        'appointments.create','appointments.read_own','appointments.update_all','appointments.cancel_all','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.manage_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;
alter function reserve_internal.creation_customers(uuid,text,uuid) owner to reserve_booking_executor;
create function public.reserve_creation_customers(target uuid,search text,after_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.creation_customers($1,$2,$3)
$$;
revoke all on function reserve_internal.creation_customers(uuid,text,uuid),public.reserve_creation_customers(uuid,text,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_customers(uuid,text,uuid),public.reserve_creation_customers(uuid,text,uuid) to authenticated;

alter function reserve_internal.creation_choices(uuid,uuid,uuid,uuid) owner to reserve_booking_executor;
create function public.reserve_creation_choices(target uuid,service uuid,location uuid,after_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.creation_choices($1,$2,$3,$4)
$$;
revoke all on function reserve_internal.creation_choices(uuid,uuid,uuid,uuid),public.reserve_creation_choices(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_choices(uuid,uuid,uuid,uuid),public.reserve_creation_choices(uuid,uuid,uuid,uuid) to authenticated;

alter function reserve_internal.creation_day(uuid,uuid,uuid,uuid,uuid,date) owner to reserve_booking_executor;
create function public.reserve_creation_day(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,on_date date) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.creation_day($1,$2,$3,$4,$5,$6)
$$;
revoke all on function reserve_internal.creation_day(uuid,uuid,uuid,uuid,uuid,date),public.reserve_creation_day(uuid,uuid,uuid,uuid,uuid,date) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_day(uuid,uuid,uuid,uuid,uuid,date),public.reserve_creation_day(uuid,uuid,uuid,uuid,uuid,date) to authenticated;

alter function reserve_internal.creation_review(uuid,uuid,uuid,uuid,uuid,bigint) owner to reserve_booking_executor;
create function public.reserve_creation_review(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint) returns jsonb
language sql volatile security invoker set search_path='' as $$
  select reserve_internal.creation_review($1,$2,$3,$4,$5,$6)
$$;
revoke all on function reserve_internal.creation_review(uuid,uuid,uuid,uuid,uuid,bigint),public.reserve_creation_review(uuid,uuid,uuid,uuid,uuid,bigint) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_review(uuid,uuid,uuid,uuid,uuid,bigint),public.reserve_creation_review(uuid,uuid,uuid,uuid,uuid,bigint) to authenticated;

alter function reserve_internal.commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean) owner to reserve_booking_executor;
create function public.reserve_commit_creation(target uuid,service uuid,location uuid,start_ms bigint,practitioner uuid,customer uuid,request_key uuid,review text,receipt_only boolean) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.commit_creation($1,$2,$3,$4,$5,$6,$7,$8,$9)
$$;
revoke all on function reserve_internal.commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean),public.reserve_commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean),public.reserve_commit_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean) to authenticated;

revoke all on function reserve_internal.require_creation_selection(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.require_creation_selection(uuid) to reserve_booking_executor;

revoke all on function reserve_internal.creation_subject(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_subject(uuid,uuid,uuid,uuid) to reserve_booking_executor;

revoke all on function reserve_internal.creation_stamp(uuid,uuid,text,reserve_internal.booking_assignment,text,bigint) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_stamp(uuid,uuid,text,reserve_internal.booking_assignment,text,bigint) to reserve_booking_executor;

revoke all on function reserve_internal.named_grid_starts(uuid,uuid,date,text,integer,jsonb,uuid,bigint) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.named_grid_starts(uuid,uuid,date,text,integer,jsonb,uuid,bigint) to reserve_booking_executor,reserve_lifecycle_executor;

revoke all on function reserve_internal.create_booking_decision(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid,text,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.create_booking_decision(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid,text,boolean) to reserve_booking_executor;

revoke create on schema reserve_internal from reserve_booking_executor;
revoke reserve_booking_executor,reserve_workspace_reader,reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
