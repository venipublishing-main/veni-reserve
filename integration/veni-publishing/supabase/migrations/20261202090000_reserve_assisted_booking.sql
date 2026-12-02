-- Website-owned forward candidate following v49. Synthetic/local rehearsal only.
begin;
grant reserve_booking_executor,reserve_booking_fence_executor to postgres;
grant create on schema reserve_internal to reserve_booking_executor;

-- BEGIN shared immutable answer validation
create function reserve_internal.require_booking(ok boolean, reason text) returns void
language plpgsql immutable security invoker set search_path='' as $$begin
  if ok is distinct from true then raise exception using errcode='P5400',message=reason; end if;
end$$;
create function reserve_internal.validate_booking_answers(a jsonb, items jsonb) returns void
language plpgsql immutable security invoker set search_path='' as $$
declare item jsonb; val jsonb; rules jsonb; kind text; k text; value text; choices jsonb;
  allowed text[]:='{}'; options text[]; choice text;
begin
  perform reserve_internal.require_booking(jsonb_typeof(a)='object','invalid_input');
  for item in select * from jsonb_array_elements(items) loop
    kind:=item->>'kind';rules:=item->'rules';k:='item_'||(item->>'id')||'_'||(item->>'revision');allowed:=array_append(allowed,k);
    -- Validate definitions before skipping optional unanswered fields.
    if kind in ('single_choice','multiple_choice') then
      perform reserve_internal.require_booking(jsonb_typeof(rules->'options')='array' and jsonb_array_length(rules->'options') between 1 and 12
        and (rules-case when kind='single_choice' then array['options'] else array['options','maxSelections'] end)='{}'
        and (select count(*)=count(distinct o->>'id') and bool_and(coalesce(jsonb_typeof(o)='object' and o-array['id','label']='{}' and
          jsonb_typeof(o->'id')='string' and o->>'id' ~ '^[a-z][a-z0-9_-]{0,31}$' and jsonb_typeof(o->'label')='string'
          and length(btrim(o->>'label')) between 1 and 100,false)) from jsonb_array_elements(rules->'options') o)
        and (not rules?'maxSelections' or (jsonb_typeof(rules->'maxSelections')='number' and rules->>'maxSelections' ~ '^[0-9]+$'
          and (rules->>'maxSelections')::integer between 1 and jsonb_array_length(rules->'options'))),'requirements_changed');
    elsif kind in ('short_text','long_text') then
      perform reserve_internal.require_booking(rules-'maxLength'='{}' and (not rules?'maxLength' or (jsonb_typeof(rules->'maxLength')='number'
        and rules->>'maxLength' ~ '^[0-9]+$' and (rules->>'maxLength')::int between 1 and case when kind='short_text' then 160 else 1200 end)),'requirements_changed');
    elsif kind in ('number','date') then
      perform reserve_internal.require_booking(rules-array['min','max']='{}' and (not (rules ?& array['min','max']) or rules->'min'<=rules->'max'),'requirements_changed');
      for choice in select jsonb_object_keys(rules) loop
        perform reserve_internal.require_booking(case kind when 'number' then jsonb_typeof(rules->choice)='number' else
          jsonb_typeof(rules->choice)='string' and rules->>choice ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$' and (rules->>choice)::date::text=rules->>choice end,'requirements_changed');
      end loop;
    else perform reserve_internal.require_booking(rules='{}' and (item->>'family'='policy' or kind in ('acknowledgement','yes_no')),'requirements_changed');
    end if;
    val:=a->k;
    if val is null then perform reserve_internal.require_booking(not (item->>'required')::boolean,'invalid_input');continue;end if;
    if item->>'family'='policy' or kind in ('yes_no','acknowledgement') then
      perform reserve_internal.require_booking(jsonb_typeof(val)='boolean' and
        (kind='yes_no' or not (item->>'required')::boolean or val='true'),'invalid_input');
    elsif kind in ('short_text','long_text') then
      value:=val#>>'{}';
      perform reserve_internal.require_booking(jsonb_typeof(val)='string' and value=btrim(value) and length(value) between 1 and
        least(coalesce((rules->>'maxLength')::int,1200),case kind when 'short_text' then 160 else 1200 end)
        and translate(value,chr(9)||chr(10)||chr(13),'') !~ '[[:cntrl:]]' and rules-'maxLength'='{}','invalid_input');
    elsif kind in ('single_choice','multiple_choice') then
      choices:=case when kind='single_choice' then jsonb_build_array(val) else val end;
      select array_agg(o->>'id' order by n) into options from jsonb_array_elements(rules->'options') with ordinality v(o,n);
      perform reserve_internal.require_booking(jsonb_typeof(choices)='array' and cardinality(options) between 1 and 12
        and jsonb_array_length(choices) between 1 and least(12,coalesce((rules->>'maxSelections')::int,12))
        and rules-array['options','maxSelections']='{}','invalid_input');
      for choice in select jsonb_array_elements_text(choices) loop
        perform reserve_internal.require_booking(choice=any(options),'invalid_input');
      end loop;
      perform reserve_internal.require_booking((select count(distinct v)=count(*) and bool_and(jsonb_typeof(v)='string') from jsonb_array_elements(choices) v),'invalid_input');
    elsif kind='number' then
      perform reserve_internal.require_booking(jsonb_typeof(val)='number' and (val::text) ~ '^-?[0-9]{1,15}([.][0-9]{1,8})?$'
        and (not rules?'min' or val::numeric >= (rules->>'min')::numeric) and (not rules?'max' or val::numeric <= (rules->>'max')::numeric)
        and rules-array['min','max']='{}','invalid_input');
    elsif kind='date' then
      value:=val#>>'{}';
      perform reserve_internal.require_booking(jsonb_typeof(val)='string' and value ~ '^(20[0-9]{2}|2100)-[0-9]{2}-[0-9]{2}$'
        and value::date::text=value and (not rules?'min' or value>=(rules->>'min')) and (not rules?'max' or value<=(rules->>'max'))
        and rules-array['min','max']='{}','invalid_input');
    else perform reserve_internal.require_booking(false,'requirements_changed');end if;
  end loop;
  perform reserve_internal.require_booking(a-allowed='{}','invalid_input');
end$$;
-- END shared immutable answer validation

insert into reserve.permissions(code,description) values
  ('booking_forms.read','Read applicable customer-facing wording for assisted creation.'),
  ('booking_answers.record','Record answers provided by the responding Customer.'),
  ('booking_policies.record','Record an explicit response for a tenant-approved purpose and channel.');
-- The migration holds the relation lock through restoration of its system mapping guard.
alter table reserve.role_permissions disable trigger mapping_guard;
insert into reserve.role_permissions(role_id,permission_code)
select r.id,p.code from reserve.roles r cross join reserve.permissions p
where r.kind='SYSTEM' and r.code in ('owner','admin','reception')
  and p.code in ('booking_forms.read','booking_answers.record','booking_policies.record');

alter table reserve.role_permissions enable trigger mapping_guard;

create table reserve_internal.assisted_capture_policy (
  tenant_id uuid not null references reserve.tenants(id),
  purpose text not null check(purpose in ('booking_terms','cancellation','privacy_notice','service_acknowledgement','required_consent')),
  channel text not null check(channel in ('telephone','in_person')),
  primary key(tenant_id,purpose,channel)
);
alter table reserve_internal.assisted_capture_policy enable row level security;
revoke all on reserve_internal.assisted_capture_policy from public,anon,authenticated,service_role;
grant select on reserve_internal.assisted_capture_policy to reserve_booking_executor;
create policy read_capture_policy on reserve_internal.assisted_capture_policy for select to reserve_booking_executor
 using(reserve_internal.operator_can_book(tenant_id));
grant select(family,customer_visible) on reserve_internal.booking_form_items to reserve_booking_executor;
grant select(family,kind,wording,rules) on reserve_internal.booking_form_revisions to reserve_booking_executor;
grant select(tenant_id,destination_kind) on reserve_internal.booking_form_settings to reserve_booking_executor;
create policy assisted_destination on reserve_internal.booking_form_settings for select to reserve_booking_executor
 using(reserve_internal.operator_can_book(tenant_id));

do $$declare rel text;
begin
 foreach rel in array array['booking_form_settings','booking_form_items','booking_form_revisions','assisted_capture_policy'] loop
  execute format('create trigger operator_booking_fence after insert or update or delete on reserve_internal.%I for each row execute function reserve_internal.advance_booking_fence()',rel);
 end loop;
 foreach rel in array array['booking_form_settings','booking_form_items','assisted_capture_policy'] loop
  execute format('create trigger require_scoped_form_change before truncate on reserve_internal.%I for each statement execute function reserve_internal.reject_mutation()',rel);
 end loop;
end$$;

-- Actor and membership come from the transaction's immutable operator request. The responding
-- Customer is the same composite participant referenced by the existing people context.
alter table reserve_internal.operator_booking_requests add unique(tenant_id,appointment_id,actor_user_id,actor_membership_id);
alter table reserve_internal.booking_people_context
 add column channel text not null default 'customer_booking',
 add column recording_user_id uuid,
 add column recording_membership_id uuid,
 add unique(tenant_id,appointment_id,channel),
 add foreign key(tenant_id,appointment_id,recording_user_id,recording_membership_id)
   references reserve_internal.operator_booking_requests(tenant_id,appointment_id,actor_user_id,actor_membership_id),
 add check ((channel='customer_booking' and recording_user_id is null and recording_membership_id is null)
   or (channel in ('telephone','in_person') and recording_user_id is not null and recording_membership_id is not null
   and primary_customer_id=booker_customer_id and relationship_claim is null));
do $$declare rel text;
begin
 foreach rel in array array['booking_answers','booking_consent_evidence'] loop
  execute format('alter table reserve_internal.%I drop constraint %I, add foreign key(tenant_id,appointment_id,channel)
    references reserve_internal.booking_people_context(tenant_id,appointment_id,channel)',rel,rel||'_channel_check');
 end loop;
end$$;
grant insert(tenant_id,appointment_id,primary_customer_id,booker_customer_id,destination_kind,destination,booker_name,
 participant_name,channel,recording_user_id,recording_membership_id) on reserve_internal.booking_people_context to reserve_booking_executor;
create policy assisted_people on reserve_internal.booking_people_context for insert to reserve_booking_executor
 with check(channel in ('telephone','in_person') and recording_user_id=reserve_internal.schedule_actor()
 and recording_membership_id=reserve_internal.current_membership_id(tenant_id) and reserve_internal.operator_can_book(tenant_id));
grant insert(tenant_id,appointment_id,item_id,revision,answer,channel) on reserve_internal.booking_answers to reserve_booking_executor;
grant insert(tenant_id,appointment_id,item_id,revision,choice,channel) on reserve_internal.booking_consent_evidence to reserve_booking_executor;
create policy assisted_answer on reserve_internal.booking_answers for insert to reserve_booking_executor
 with check(channel in ('telephone','in_person') and reserve_internal.has_capability(tenant_id,'booking_answers.record'));
create policy assisted_policy_response on reserve_internal.booking_consent_evidence for insert to reserve_booking_executor
 with check(channel in ('telephone','in_person') and reserve_internal.has_capability(tenant_id,'booking_policies.record'));

create function reserve_internal.creation_customer_label(target uuid,customer uuid) returns text
language plpgsql stable security invoker set search_path='' as $$
declare label text;
begin
 perform reserve_internal.require_creation_selection(target);
 select p.given_name||' '||p.surname into label from reserve_internal.customer_profiles p where p.tenant_id=target and p.customer_id=customer;
 if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
 return label;
end$$;

create function reserve_internal.assisted_mac(binding jsonb) returns text
language sql stable strict security invoker set search_path='' as $$
 select encode(extensions.hmac(convert_to(binding::text,'UTF8'),secret,'sha256'),'hex') from reserve_internal.creation_offer_key
$$;

create function reserve_internal.creation_requirements(target uuid,customer uuid,service uuid,location uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare form jsonb; items jsonb; dest text; row record; item_count integer:=0; channels jsonb;
 can_read boolean; can_answer boolean; can_record boolean;
begin
 perform reserve_internal.creation_customer_label(target,customer);
 if not exists(select from reserve_internal.eligibility_links e join reserve_internal.services s
   on (s.tenant_id,s.id)=(e.tenant_id,e.service_id) join reserve_internal.locations l
   on (l.tenant_id,l.id)=(e.tenant_id,e.location_id) where e.tenant_id=target and e.kind='SERVICE_LOCATION'
   and e.enabled and e.service_id=service and e.location_id=location and s.status='ACTIVE' and l.status='ACTIVE') then
   raise exception using errcode='PT409',message='subject_unavailable'; end if;
 items:='[]';
 can_read:=reserve_internal.has_capability(target,'booking_forms.read');
 can_answer:=reserve_internal.has_capability(target,'booking_answers.record');
 can_record:=reserve_internal.has_capability(target,'booking_policies.record');
 for row in select i.id,i.customer_visible,r.revision,r.family,r.kind,r.wording,r.rules,r.required
   from reserve_internal.booking_form_items i join reserve_internal.booking_form_revisions r
   on (r.tenant_id,r.item_id,r.revision,r.family)=(i.tenant_id,i.id,i.published_revision,i.family)
   where i.tenant_id=target and not i.archived and (r.service_id is null or r.service_id=service)
   and (r.location_id is null or r.location_id=location) and (r.required or (i.customer_visible and r.kind<>'marketing'))
   order by i.id limit 25 loop
   item_count:=item_count+1;
   if item_count>24 then raise exception using errcode='PT409',message='evidence_required'; end if;
   if not row.customer_visible then raise exception using errcode='PT409',message='evidence_required'; end if;
   if not can_read then
     if row.required then raise exception using errcode='PT403',message='unauthorized'; end if;
     continue;
   end if;
   if row.family='policy' then
     select coalesce(jsonb_agg(p.channel order by p.channel),'[]') into channels from reserve_internal.assisted_capture_policy p
       where p.tenant_id=target and p.purpose=row.kind and can_record;
   else channels:=case when can_answer then '["in_person","telephone"]'::jsonb else '[]' end;
   end if;
   if channels='[]' then
     if row.required then raise exception using errcode='PT409',message='evidence_required'; end if;
   else items:=items||jsonb_build_array((to_jsonb(row)-'customer_visible')||jsonb_build_object('channels',channels)); end if;
 end loop;
 select s.destination_kind into dest from reserve_internal.booking_form_settings s where s.tenant_id=target;
 if dest is null then
   if exists(select from jsonb_array_elements(items) i where (i->>'required')::boolean) then
     raise exception using errcode='PT409',message='evidence_required'; end if;
   items:='[]';
 end if;
 -- Validate the whole definition (including rule keys and option shapes) before returning it
 -- to any client. Suppress only the requirement to supply values during discovery.
 perform reserve_internal.validate_booking_answers('{}',coalesce((select jsonb_agg(i||'{"required":false}'::jsonb)
   from jsonb_array_elements(items) i),'[]'));
 form:=jsonb_build_object('items',items,'contact',dest);
 return form||jsonb_build_object('version',reserve_internal.assisted_mac(jsonb_build_array('requirements',target,customer,service,location,form)));
exception when sqlstate 'P5400' or data_exception then raise exception using errcode='PT409',message='evidence_required';
end$$;

create function reserve_internal.check_capture(form jsonb,capture jsonb) returns jsonb
language plpgsql immutable security invoker set search_path='' as $$
declare channel text:=capture->>'channel'; dest text:=capture->>'destination'; answers jsonb; items jsonb;
begin
 if jsonb_typeof(capture) is distinct from 'object' or octet_length(capture::text)>24576
   or not capture ?& array['channel','destination','version','responses'] or capture-array['channel','destination','version','responses']<>'{}'
   or capture->'version' is distinct from form->'version' then raise exception using errcode='PT409',message='offer_changed'; end if;
 if channel is null or channel not in ('telephone','in_person') or jsonb_typeof(capture->'destination')<>'string'
   or dest is null or length(dest)>254 or not (case form->>'contact' when 'email' then
     dest=lower(dest) and dest ~ '^[^[:space:]@[:cntrl:]]+@[^[:space:]@[:cntrl:]]+[.][^[:space:]@[:cntrl:]]+$'
     when 'telephone' then dest ~ '^[+][1-9][0-9]{6,14}$' else false end)
   then raise exception using errcode='PT400',message='invalid_input'; end if;
 if form->'items'='[]' or exists(select from jsonb_array_elements(form->'items') i where (i->>'required')::boolean and not (i->'channels' ? channel))
   then raise exception using errcode='PT409',message='evidence_required'; end if;
 select coalesce(jsonb_agg(i),'[]') into items from jsonb_array_elements(form->'items') i where i->'channels' ? channel;
 if jsonb_typeof(capture->'responses') is distinct from 'array' or jsonb_array_length(capture->'responses')>24
   then raise exception using errcode='PT400',message='invalid_input'; end if;
 if exists(select from jsonb_array_elements(capture->'responses') r where jsonb_typeof(r)<>'object' or not r ?& array['key','value']
   or r-array['key','value']<>'{}' or jsonb_typeof(r->'key')<>'string') then raise exception using errcode='PT400',message='invalid_input'; end if;
 select coalesce(jsonb_object_agg(r->>'key',r->'value'),'{}') into answers from jsonb_array_elements(capture->'responses') r;
 if jsonb_array_length(capture->'responses')<>(select count(*) from jsonb_object_keys(answers)) then raise exception using errcode='PT400',message='invalid_input'; end if;
 perform reserve_internal.validate_booking_answers(answers,items);
 return answers;
exception when sqlstate 'P5400' or data_exception then raise exception using errcode='PT400',message='invalid_input';
end$$;
create function reserve_internal.capture_proof(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,capture jsonb)
returns text language sql stable strict security invoker set search_path='' as $$
 select reserve_internal.assisted_mac(jsonb_build_array('capture-v3',reserve_internal.schedule_actor(),target,customer,service,location,practitioner,start_ms,capture))
$$;
create function reserve_internal.assisted_stamp(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,capture jsonb,material text)
returns text language sql stable strict security invoker set search_path='' as $$
 select offer||'.'||reserve_internal.assisted_mac(jsonb_build_array('expiry-v3',reserve_internal.schedule_actor(),
   target,customer,service,location,practitioner,start_ms,offer)) from
   (select '3.'||split_part(material,'.',1)||'.'||proof||'.'||reserve_internal.assisted_mac(jsonb_build_array('assisted-offer-v3',material,proof)) as offer
    from (select reserve_internal.capture_proof(target,customer,service,location,practitioner,start_ms,capture) proof) signed) reviewed
$$;
create or replace function reserve_internal.creation_day(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,on_date date) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare d jsonb; grid integer; starts bigint[]; form jsonb;
begin
  form:=reserve_internal.creation_requirements(target,customer,service,location);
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
  return jsonb_build_object('starts',starts,'timezone',d->>'timezone','date',on_date,'form',form);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;
create function reserve_internal.review_booking(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,capture jsonb)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare a reserve_internal.booking_assignment; label text; business_zone text; form jsonb; proof text; issued bigint:=floor(extract(epoch from reserve_internal.operator_commit_time()));
begin
  if capture is null then label:=reserve_internal.creation_subject(target,customer,service,location);
  else
    label:=reserve_internal.creation_customer_label(target,customer);
    form:=reserve_internal.creation_requirements(target,customer,service,location);
    perform reserve_internal.check_capture(form,capture);
  end if;
  if start_ms is null or start_ms%60000<>0 or start_ms not between 0 and 253402127999999 then
    raise exception using errcode='PT400',message='invalid_input'; end if;
  a:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,'NAMED',practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  proof:=reserve_internal.creation_stamp(target,customer,label,a,business_zone,issued);
  if capture is not null then proof:=reserve_internal.assisted_stamp(target,customer,service,location,practitioner,start_ms,capture,proof); end if;
  return jsonb_build_object('customer_name',label,'service_name',a.service_name,'location_name',a.location_name,'staff_name',a.staff_name,
    'business_timezone',business_zone,'location_timezone',a.location_timezone,'practitioner_timezone',a.practitioner_timezone,
    'duration_minutes',a.duration_minutes,'buffer_before_minutes',a.buffer_before_minutes,'buffer_after_minutes',a.buffer_after_minutes,
    'notice_minutes',a.notice_minutes,'horizon_days',a.horizon_days,'grid_minutes',a.grid_minutes,
    'start_ms',start_ms,'review',proof);
exception when insufficient_privilege then raise exception using errcode='PT409',message='subject_unavailable';
end $$;
create function reserve_internal.write_reviewed_booking(target uuid, service uuid, location uuid, start_ms bigint,
  selection text, practitioner uuid, customer uuid, request_key uuid, review text, receipt_only boolean,capture jsonb) returns jsonb
language plpgsql volatile security invoker set search_path='' as $$
declare
  actor uuid:=reserve_internal.schedule_actor(); fingerprint jsonb; prior reserve_internal.operator_booking_requests;
  booking uuid:=gen_random_uuid(); ref text; assignment reserve_internal.booking_assignment;
  result jsonb; generation_at_commit bigint; issued bigint; now_seconds bigint; label text; business_zone text; answers jsonb; form jsonb; item jsonb; val jsonb; expected_review text;
  assisted boolean:=coalesce(review like '3.%.%.%',false); channel text:=capture->>'channel';
begin
  if not reserve_internal.operator_can_book(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(service,location,start_ms,selection,customer,request_key)<>6 or start_ms%60000<>0
    or start_ms not between 0 and 253402127999999 or selection not in ('NAMED','NO_PREFERENCE')
    or ((selection='NAMED')<>(practitioner is not null)) then raise exception using errcode='PT400',message='invalid_input'; end if;
  fingerprint:=jsonb_build_array(1,service,location,start_ms,selection,practitioner,customer);
  if assisted then
    if capture is not null and octet_length(capture::text)>24576 then raise exception using errcode='PT400',message='invalid_input'; end if;
    if selection<>'NAMED' or review !~ '^3[.][0-9]{1,12}([.][0-9a-f]{64}){3}$' then raise exception using errcode='PT400',message='invalid_input'; end if;
    fingerprint:=jsonb_build_array(3,service,location,start_ms,selection,practitioner,customer,review);
    if capture is not null and split_part(review,'.',3)<>reserve_internal.capture_proof(target,customer,service,location,practitioner,start_ms,capture) then
      raise exception using errcode='PT409',message='idempotency_conflict'; end if;

  elsif capture is not null then raise exception using errcode='PT400',message='invalid_input';
  elsif review is not null then
    if selection<>'NAMED' or review !~ '^[0-9]{1,12}[.][0-9a-f]{64}$' then raise exception using errcode='PT400',message='invalid_input'; end if;
    fingerprint:=jsonb_build_array(2,service,location,start_ms,selection,practitioner,customer,review);
  end if;
  select * into prior from reserve_internal.operator_booking_requests r where r.tenant_id=target and r.actor_user_id=actor
    and r.request_key=write_reviewed_booking.request_key;
  if found then
    if prior.fingerprint<>fingerprint then raise exception using errcode='PT409',message='idempotency_conflict'; end if;
    result:=reserve_internal.initial_booking_result(target,prior.appointment_id);
    if result is null then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    return result;
  end if;
  if review is null then raise exception using errcode='PT409',message='reviewed_creation_required'; end if;
  if receipt_only is true then return jsonb_build_object('recorded',false); end if;
  if receipt_only is null then raise exception using errcode='PT400',message='invalid_input'; end if;
  -- An explicit expired-attempt reconciliation may carry only the journal proof. It can
  -- return an existing receipt or retire a permanently expired offer, never create.
  if assisted and capture is null then
    if split_part(review,'.',5)<>reserve_internal.assisted_mac(jsonb_build_array('expiry-v3',actor,target,customer,service,location,
        practitioner,start_ms,left(review,length(review)-65))) then raise exception using errcode='PT400',message='invalid_input'; end if;
    if floor(extract(epoch from reserve_internal.operator_commit_time()))<=split_part(review,'.',2)::bigint+600 then
      raise exception using errcode='PT409',message='offer_still_current';
    end if;
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
    if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
    return jsonb_build_object('expired',true);
  end if;
  if assisted then
    label:=reserve_internal.creation_customer_label(target,customer);
    form:=reserve_internal.creation_requirements(target,customer,service,location);
    answers:=reserve_internal.check_capture(form,capture);
  else label:=reserve_internal.creation_subject(target,customer,service,location);
  end if;
  -- Shared with all relevant catalogue/schedule writers. A changed fence after snapshot
  -- acquisition yields 40001. Only successful new requests retain this update.
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target returning generation into generation_at_commit;
  if not found then raise exception using errcode='PT409',message='required_source_unavailable'; end if;
  insert into reserve_internal.operator_booking_requests values(target,actor,request_key,reserve_internal.current_membership_id(target),generation_at_commit,fingerprint,booking);

  if not exists(select from reserve_internal.customers c where c.tenant_id=target and c.id=customer)
    then raise exception using errcode='PT409',message='subject_unavailable'; end if;
  assignment:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,selection,practitioner,null);
  select timezone into strict business_zone from reserve_internal.tenant_business_settings where tenant_id=target;
  issued:=split_part(review,'.',case when assisted then 2 else 1 end)::bigint;
  expected_review:=reserve_internal.creation_stamp(target,customer,label,assignment,business_zone,issued);
  if assisted then expected_review:=reserve_internal.assisted_stamp(target,customer,service,location,practitioner,start_ms,capture,expected_review); end if;
  now_seconds:=floor(extract(epoch from reserve_internal.operator_commit_time()));
  if issued>now_seconds or now_seconds-issued>600 or
    review is distinct from expected_review then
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
  if assisted then
    insert into reserve_internal.booking_people_context(tenant_id,appointment_id,primary_customer_id,booker_customer_id,
      destination_kind,destination,booker_name,participant_name,channel,recording_user_id,recording_membership_id)
      values(target,booking,customer,customer,form->>'contact',capture->>'destination',label,label,channel,actor,reserve_internal.current_membership_id(target));
    for item in select * from jsonb_array_elements(form->'items') loop
      val:=answers->('item_'||(item->>'id')||'_'||(item->>'revision'));
      if val is null then continue; end if;
      if item->>'family'='question' then
        insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,channel)
          values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,val,channel);
      else
        insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,channel)
          values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,val::boolean,channel);
      end if;
    end loop;
  end if;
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
create or replace function reserve_internal.create_booking_decision(target uuid,service uuid,location uuid,start_ms bigint,selection text,practitioner uuid,customer uuid,request_key uuid,review text,receipt_only boolean) returns jsonb
language sql volatile security invoker set search_path='' as $$
 select reserve_internal.write_reviewed_booking($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,null)
$$;
create or replace function reserve_internal.creation_review(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint) returns jsonb
language sql volatile security definer set search_path='' as $$
 select reserve_internal.review_booking($1,$2,$3,$4,$5,$6,null)
$$;
create function reserve_internal.commit_assisted_creation(target uuid,service uuid,location uuid,start_ms bigint,practitioner uuid,customer uuid,request_key uuid,review text,receipt_only boolean,capture jsonb) returns jsonb
language sql volatile security definer set search_path='' as $$
 select reserve_internal.write_reviewed_booking($1,$2,$3,$4,'NAMED',$5,$6,$7,$8,$9,$10)
$$;
alter function reserve_internal.creation_requirements(uuid,uuid,uuid,uuid) owner to reserve_booking_executor;
create function public.reserve_creation_requirements(target uuid,customer uuid,service uuid,location uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
 select reserve_internal.creation_requirements($1,$2,$3,$4)
$$;
revoke all on function reserve_internal.creation_requirements(uuid,uuid,uuid,uuid),public.reserve_creation_requirements(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_requirements(uuid,uuid,uuid,uuid),public.reserve_creation_requirements(uuid,uuid,uuid,uuid) to authenticated;
alter function reserve_internal.review_booking(uuid,uuid,uuid,uuid,uuid,bigint,jsonb) owner to reserve_booking_executor;
create function public.reserve_review_booking(target uuid,customer uuid,service uuid,location uuid,practitioner uuid,start_ms bigint,capture jsonb) returns jsonb
language sql volatile security invoker set search_path='' as $$
 select reserve_internal.review_booking($1,$2,$3,$4,$5,$6,$7)
$$;
revoke all on function reserve_internal.review_booking(uuid,uuid,uuid,uuid,uuid,bigint,jsonb),public.reserve_review_booking(uuid,uuid,uuid,uuid,uuid,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.review_booking(uuid,uuid,uuid,uuid,uuid,bigint,jsonb),public.reserve_review_booking(uuid,uuid,uuid,uuid,uuid,bigint,jsonb) to authenticated;
alter function reserve_internal.commit_assisted_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean,jsonb) owner to reserve_booking_executor;
create function public.reserve_commit_assisted_creation(target uuid,service uuid,location uuid,start_ms bigint,practitioner uuid,customer uuid,request_key uuid,review text,receipt_only boolean,capture jsonb) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
 select reserve_internal.commit_assisted_creation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
$$;
revoke all on function reserve_internal.commit_assisted_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean,jsonb),public.reserve_commit_assisted_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.commit_assisted_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean,jsonb),public.reserve_commit_assisted_creation(uuid,uuid,uuid,bigint,uuid,uuid,uuid,text,boolean,jsonb) to authenticated;
revoke all on function reserve_internal.assisted_mac(jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.assisted_mac(jsonb) to reserve_booking_executor;
revoke all on function reserve_internal.require_booking(boolean,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.require_booking(boolean,text) to reserve_booking_executor;
revoke all on function reserve_internal.validate_booking_answers(jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.validate_booking_answers(jsonb,jsonb) to reserve_booking_executor;
revoke all on function reserve_internal.creation_customer_label(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.creation_customer_label(uuid,uuid) to reserve_booking_executor;
revoke all on function reserve_internal.check_capture(jsonb,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.check_capture(jsonb,jsonb) to reserve_booking_executor;
revoke all on function reserve_internal.capture_proof(uuid,uuid,uuid,uuid,uuid,bigint,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.capture_proof(uuid,uuid,uuid,uuid,uuid,bigint,jsonb) to reserve_booking_executor;
revoke all on function reserve_internal.assisted_stamp(uuid,uuid,uuid,uuid,uuid,bigint,jsonb,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.assisted_stamp(uuid,uuid,uuid,uuid,uuid,bigint,jsonb,text) to reserve_booking_executor;
revoke all on function reserve_internal.write_reviewed_booking(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid,text,boolean,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.write_reviewed_booking(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid,text,boolean,jsonb) to reserve_booking_executor;
revoke create on schema reserve_internal from reserve_booking_executor;
revoke reserve_booking_executor,reserve_booking_fence_executor from postgres;
notify pgrst,'reload schema';
commit;
