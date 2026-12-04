-- Website ledger candidate v54. The publication reader defaults to unavailable.
begin;
create role reserve_request_executor nologin noinherit nobypassrls;
grant reserve_request_executor,reserve_booking_executor,reserve_guest_executor,reserve_admission_reader,reserve_workspace_reader to postgres;
grant usage,create on schema reserve_internal to reserve_request_executor,reserve_booking_executor,reserve_guest_executor,reserve_admission_reader,reserve_workspace_reader;
grant usage on schema reserve,extensions to reserve_request_executor;
insert into reserve.permissions(code,description) values
 ('requests.list','List operational booking requests.'),('requests.read','Read a booking request and its original responses.'),
 ('requests.accept','Approve conversion of the original booking request.'),('requests.decline','Decline a pending request.');
alter table reserve.role_permissions disable trigger mapping_guard;
insert into reserve.role_permissions(role_id,permission_code)
 select r.id,p.code from reserve.roles r cross join reserve.permissions p
 where r.kind='SYSTEM' and r.code in ('owner','admin','reception') and p.code in ('requests.list','requests.read','requests.accept','requests.decline');
alter table reserve.role_permissions enable trigger mapping_guard;

alter table reserve_internal.booking_request_events drop constraint booking_request_events_check,
 add check((revision=1 and state='PENDING') or (revision=2 and state in ('ACCEPTED','DECLINED','WITHDRAWN','EXPIRED'))),
 add unique(id,revision,state);
create table reserve_internal.request_decisions(
 tenant_id uuid not null, request_id uuid primary key, revision integer not null check(revision=2),
 state reserve_internal.booking_request_state not null check(state in ('ACCEPTED','DECLINED')),
 reason text, actor uuid not null references reserve.users(id), membership uuid not null references reserve.memberships(id),
 operation uuid not null, proof text not null, decided_at timestamptz not null,
 appointment_id uuid, reference text, transaction_id xid8 not null unique,
 unique(tenant_id,actor,operation),unique(tenant_id,appointment_id),
 foreign key(tenant_id,request_id) references reserve_internal.guest_operations(tenant_id,id),
 foreign key(request_id,revision,state) references reserve_internal.booking_request_events(id,revision,state) deferrable initially deferred,
 foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id) deferrable initially deferred,
 check((state='ACCEPTED')=(appointment_id is not null) and (state='ACCEPTED')=(reference is not null)),
 check((state='ACCEPTED' and reason is null) or (state='DECLINED' and reason is not null and reason in ('unavailable_time','cannot_accommodate','duplicate','other')))
);
alter table reserve_internal.request_decisions enable row level security;
revoke all on reserve_internal.request_decisions from public,anon,authenticated,service_role;
create trigger retain_request_decision before update or delete or truncate on reserve_internal.request_decisions
 for each statement execute function reserve_internal.reject_mutation();
create index request_queue_page on reserve_internal.guest_operations(tenant_id,submitted desc,id desc) where appointment_id is null;

grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
 reserve_internal.has_capability(uuid,text),reserve_internal.tenant_access_enabled(uuid),reserve_internal.booking_admission(uuid,uuid),
 reserve_internal.guest_time(),reserve_internal.new_unverified_customer(uuid,text,text,text,text) to reserve_request_executor;
grant execute on function reserve_internal.consumes_capacity(reserve_internal.appointment_status) to reserve_request_executor;
grant select(id,status) on reserve.tenants to reserve_request_executor;
create policy request_active_tenant on reserve.tenants for select to reserve_request_executor using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));

create function reserve_internal.request_allowed(t uuid,cap text) returns boolean language sql stable security definer set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and reserve_internal.current_membership_id(t) is not null
 and exists(select from reserve.tenants where id=t and status='ACTIVE') and reserve_internal.has_capability(t,'tenant.read')
 and reserve_internal.has_capability(t,cap) and (cap<>'requests.accept' or (
 reserve_internal.has_capability(t,'appointments.create') and reserve_internal.has_capability(t,'customers.read_all')
 and reserve_internal.has_capability(t,'services.read') and reserve_internal.has_capability(t,'staff.read')
 and (reserve_internal.has_capability(t,'availability.read_all') or reserve_internal.has_capability(t,'availability.manage_all'))))
$$;
grant select on reserve_internal.request_decisions to reserve_guest_executor;
create policy ledger_quota_link on reserve_internal.request_decisions for select to reserve_guest_executor using(true);
do $$declare rel text;begin
 foreach rel in array array['request_decisions','booking_requests','booking_request_events','guest_operations','operator_booking_gates'] loop
  execute format('grant select on reserve_internal.%I to reserve_request_executor',rel);
  execute format('create policy reception_read on reserve_internal.%I for select to reserve_request_executor using(true)',rel);
 end loop;
 foreach rel in array array['request_decisions','booking_request_events','public_booking_principals','customers','customer_profiles','appointments','appointment_history','booking_participants','booking_people_context','booking_answers','booking_consent_evidence','appointment_outbox'] loop
  execute format('grant insert on reserve_internal.%I to reserve_request_executor',rel);
  execute format('create policy reception_insert on reserve_internal.%I for insert to reserve_request_executor with check(true)',rel);
 end loop;
end$$;
grant select(id,tenant_id) on reserve_internal.customers to reserve_request_executor;
create policy reception_customer on reserve_internal.customers for select to reserve_request_executor using(true);
create policy reception_lock on reserve_internal.booking_requests for update to reserve_request_executor using(true) with check(false);
grant update(expires) on reserve_internal.booking_requests to reserve_request_executor;
grant update(generation) on reserve_internal.operator_booking_gates to reserve_request_executor;
create policy reception_fence on reserve_internal.operator_booking_gates for update to reserve_request_executor using(true) with check(true);

-- The adopted implementation supplies a fenced Website publication + Account decision,
-- effective public form and public terms. An uninstalled adapter denies conversion.
create function reserve_internal.request_public_context(t uuid,site text,version uuid,service uuid,location uuid,staff uuid)
returns jsonb language sql stable set search_path='' as $$select null::jsonb$$;
create function reserve_internal.request_stamp(binding jsonb) returns text language sql stable strict security definer set search_path='' as $$
 select reserve_internal.assisted_mac(jsonb_build_array('reception-decision',binding))
$$;
alter function reserve_internal.request_stamp(jsonb) owner to reserve_booking_executor;
revoke all on function reserve_internal.request_stamp(jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.request_stamp(jsonb) to reserve_request_executor;

create function reserve_internal.request_assignment(t uuid,service uuid,location uuid,staff uuid,start_ms bigint)
returns reserve_internal.booking_assignment language plpgsql volatile security definer set search_path='' as $$
begin
 perform reserve_internal.require_creation_selection(t);
 return reserve_internal.resolve_booking_assignment(t,service,location,start_ms,'NAMED',staff,null);
end$$;
alter function reserve_internal.request_assignment(uuid,uuid,uuid,uuid,bigint) owner to reserve_booking_executor;
revoke all on function reserve_internal.request_assignment(uuid,uuid,uuid,uuid,bigint),reserve_internal.request_public_context(uuid,text,uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.request_assignment(uuid,uuid,uuid,uuid,bigint),reserve_internal.request_public_context(uuid,text,uuid,uuid,uuid,uuid) to reserve_request_executor;

-- Interpret a converted guest operation through its permanent link. Only v53 operations count.
create function reserve_internal.guest_limits(t uuid,g bytea,c bytea,signal bytea,instant boolean,omit uuid,at_time timestamptz)
returns boolean language sql stable security definer set search_path='' as $$
 with operations as (
 select o.id,o.guest,o.contact,o.duplicate_signal,coalesce(o.appointment_id,d.appointment_id) booking
 from reserve_internal.guest_operations o left join reserve_internal.request_decisions d on d.request_id=o.id
 where o.tenant_id=t and o.id is distinct from omit
 ), live as (
 select x.* from operations x left join reserve_internal.appointments a on a.tenant_id=t and a.id=x.booking
 left join reserve_internal.booking_requests r on r.id=x.id
 where (x.booking is null and r.expires>at_time and not exists(select from reserve_internal.booking_request_events e where e.id=r.id and e.revision=2))
 or (a.start_ms>extract(epoch from at_time)*1000 and a.status in ('SCHEDULED','CHECKED_IN','IN_PROGRESS')))
 select count(*) filter(where duplicate_signal=signal)=0 and (instant or count(*) filter(where booking is null)<50)
 and greatest(count(*) filter(where guest=g and (booking is not null)=instant),
 count(*) filter(where contact=c and (booking is not null)=instant))<case when instant then 3 else 2 end from live
$$;
alter function reserve_internal.guest_limits(uuid,bytea,bytea,bytea,boolean,uuid,timestamptz) owner to reserve_guest_executor;
revoke all on function reserve_internal.guest_limits(uuid,bytea,bytea,bytea,boolean,uuid,timestamptz) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.guest_limits(uuid,bytea,bytea,bytea,boolean,uuid,timestamptz) to reserve_request_executor;

create function reserve_internal.conversion_matches(t uuid,principal uuid,service uuid,revision integer,booking uuid,operator_id uuid,start_ms bigint)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from reserve_internal.request_decisions d join reserve_internal.guest_operations o on o.id=d.request_id
 where d.tenant_id=t and d.state='ACCEPTED' and d.transaction_id=pg_current_xact_id_if_assigned()
 and o.actor=principal and o.service=conversion_matches.service and d.actor=reserve_internal.schedule_actor()
 and (case when booking is null then o.admission=conversion_matches.revision else d.appointment_id=booking and d.actor=operator_id and o.start_ms=conversion_matches.start_ms end)
 and reserve_internal.booking_admission(t,o.service)->>'effective'='APPROVAL_REQUIRED'
 and (reserve_internal.booking_admission(t,o.service)->>'revision')::int=o.admission)
$$;
grant execute on function reserve_internal.conversion_matches(uuid,uuid,uuid,integer,uuid,uuid,bigint) to reserve_admission_reader,reserve_guest_executor;

create or replace function reserve_internal.guest_begin(t uuid, slug text,actor uuid,op uuid,recovery text,p jsonb,kind text,booking uuid,proof jsonb)
returns void language plpgsql volatile security definer set search_path='' as $$
declare c reserve_internal.guest_challenges; epoch timestamptz; duplicate_key bytea; counts record;
 policy jsonb:=reserve_internal.booking_admission(t,(p->>'service')::uuid);
begin
 if current_setting('transaction_isolation')<>'serializable' or kind is null or kind not in ('INSTANT','APPROVAL_REQUIRED')
  or (booking is null)<>(kind='APPROVAL_REQUIRED') or policy->>'effective' is distinct from kind or policy->'revision' is distinct from p->'admission'
  or p#>>'{people,mode}' is distinct from 'self' or recovery is null or recovery !~ '^[a-f0-9]{64}$'
  then raise exception using errcode='P5400',message='admission_changed';end if;
 update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=t;
 if not found then raise exception using errcode='P5400',message='authority_unavailable';end if;
 delete from reserve_internal.guest_challenges where id=(proof->>'challenge')::uuid and tenant_id=t and purpose=kind
 and guest=reserve_internal.guest_digest('guest',t,proof->>'identity') and contact=reserve_internal.guest_digest('email',t,lower(btrim(p#>>'{people,email}')))
 and proof_hash=sha256(convert_to(proof->>'secret','UTF8')) and expires>reserve_internal.guest_time() returning * into c;
 if not found then raise exception using errcode='P5400',message='verification_required';end if;
 epoch:=reserve_internal.guest_time();
 duplicate_key:=reserve_internal.guest_digest('duplicate',t,jsonb_build_array(encode(c.contact,'hex'),lower(btrim(p#>>'{people,first}')),lower(btrim(p#>>'{people,last}')),p->'service',p->'start')::text);
 if (select count(*) from reserve_internal.guest_operations where tenant_id=t and submitted>=date_trunc('day',epoch,'UTC'))>=100 then
  raise exception using errcode='P5400',message='practice_contact';end if;
 if not reserve_internal.guest_limits(t,c.guest,c.contact,duplicate_key,booking is not null,null,epoch) then raise exception using errcode='P5400',message='practice_contact';end if;
 insert into reserve_internal.guest_operations values(op,t,slug,actor,c.guest,c.contact,c.id,sha256(convert_to(recovery,'UTF8')),
 extensions.hmac(convert_to(p::text,'UTF8'),convert_to(recovery,'UTF8'),'sha256'),duplicate_key,(p->>'version')::uuid,(policy->>'revision')::int,
 (p->>'service')::uuid,(p->>'start')::bigint,booking,pg_current_xact_id(),epoch);
end$$;

create or replace function reserve_internal.enforce_public_admission() returns trigger
language plpgsql security definer set search_path='' as $$
declare service uuid; expected integer; policy jsonb;
begin
 if tg_table_name='appointments' then
  if new.action_source='ADMIN' and reserve_internal.conversion_matches(new.tenant_id,new.origin_principal_id,new.service_id,null,new.id,new.actor_user_id,new.start_ms) then return new; end if;
 elsif new.active_transaction is null and reserve_internal.conversion_matches(new.tenant_id,new.id,new.reviewed_service,new.admission_revision,null,null,null) then return new;
 end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='P5400',message='transaction_unavailable'; end if;
  if tg_table_name='public_booking_principals' then
    service:=new.reviewed_service; expected:=new.admission_revision;
    if new.active_transaction is distinct from pg_current_xact_id() then raise exception using errcode='P5400',message='authority_unavailable'; end if;
  else
    service:=new.service_id;
    select p.admission_revision into expected from reserve_internal.public_booking_principals p
      where p.tenant_id=new.tenant_id and p.id=new.origin_principal_id and p.reviewed_service=service and p.active_transaction=pg_current_xact_id();
  end if;
  policy:=reserve_internal.booking_admission(new.tenant_id,service);
  if service is null or expected is null or expected<=0 or policy->>'effective'<>'INSTANT'
    or expected<>(policy->>'revision')::integer then raise exception using errcode='P5400',message='admission_changed'; end if;
  return new;
end $$;

create or replace function reserve_internal.require_guest_operation() returns trigger language plpgsql security definer set search_path='' as $$
declare o reserve_internal.guest_operations;
begin
 if tg_table_name='appointments' then
  if new.action_source='ADMIN' and reserve_internal.conversion_matches(new.tenant_id,new.origin_principal_id,new.service_id,null,new.id,new.actor_user_id,new.start_ms) then return new; end if;
 elsif new.active_transaction is null and reserve_internal.conversion_matches(new.tenant_id,new.id,new.reviewed_service,new.admission_revision,null,null,null) then return new;
 end if;
 select * into o from reserve_internal.guest_operations where tenant_id=new.tenant_id and transaction_id=pg_current_xact_id_if_assigned();
 if not found or o.appointment_id is null then raise exception using errcode='P5400',message='verification_required';end if;
 if tg_table_name='appointments' then
  if (new.id,new.origin_principal_id,new.service_id,new.start_ms) is distinct from (o.appointment_id,o.actor,o.service,o.start_ms) then raise exception using errcode='P5400',message='verification_required';end if;
 elsif (new.id,new.reviewed_service,new.admission_revision) is distinct from (o.actor,o.service,o.admission) then raise exception using errcode='P5400',message='verification_required';end if;
 return new;
end$$;

create or replace function reserve_internal.guard_appointment() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  if tg_op='INSERT' then
    if new.status<>'SCHEDULED' or new.revision<>1 or (new.action_source<>new.booking_source and not
      (current_user='reserve_request_executor' and new.booking_source='PUBLIC_BOOKING' and new.action_source='ADMIN' and new.actor_user_id is not null)) then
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
        'requests.list','requests.read','requests.accept','requests.decline','tenant.read','tenant.settings_manage','calendar.read_all','calendar.read_own','appointments.read_all',
        'appointments.create','appointments.read_own','appointments.update_all','appointments.cancel_all','customers.create','customers.update','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.manage_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;

create or replace function reserve_internal.guest_receipt(slug text,op uuid,secret text,expected integer,p jsonb default null) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare o reserve_internal.guest_operations; r reserve_internal.booking_requests; e reserve_internal.booking_request_events;
begin
 select * into o from reserve_internal.guest_operations where id=op and guest_operations.slug=guest_receipt.slug
 and appointment_id is null and credential_hash=sha256(convert_to(secret,'UTF8')) and submitted+interval '24 hours'>reserve_internal.guest_time();
 if not found then return null;end if;
 if p is not null and o.fingerprint<>extensions.hmac(convert_to(p::text,'UTF8'),convert_to(secret,'UTF8'),'sha256') then
  raise exception using errcode='P5400',message='idempotency_conflict';end if;
 select * into strict r from reserve_internal.booking_requests where id=op for update;
 select * into strict e from reserve_internal.booking_request_events where id=op order by revision desc limit 1;
 if e.state='PENDING' and r.expires<=reserve_internal.guest_time() then
  insert into reserve_internal.booking_request_events values(op,2,'EXPIRED',r.expires) returning * into e;
 elsif expected=1 and e.state='PENDING' then
  insert into reserve_internal.booking_request_events values(op,2,'WITHDRAWN',reserve_internal.guest_time()) returning * into e;
 elsif expected is not null and (expected<>1 or e.state<>'WITHDRAWN') then raise exception using errcode='P5400',message='stale_request';end if;
 return jsonb_build_object('reference',op,'state',e.state,'revision',e.revision,'expires',r.expires) ||
  case when e.state='ACCEPTED' then jsonb_build_object('appointment_reference',(select reference from reserve_internal.request_decisions where request_id=op))
       else '{}'::jsonb end;
end$$;

create function reserve_internal.request_queue(target uuid,filter_state text,before_time timestamptz,before_id uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare result jsonb; as_of timestamptz:=reserve_internal.guest_time();
begin
 if not reserve_internal.request_allowed(target,'requests.list') then raise exception using errcode='PT403',message='unauthorized'; end if;
 if filter_state is null or filter_state not in ('PENDING','ACCEPTED','DECLINED','EXPIRED','WITHDRAWN') or (before_id is null)<>(before_time is null)
 then raise exception using errcode='PT400',message='invalid_request'; end if;
 select coalesce(jsonb_agg(to_jsonb(q) order by q.submitted desc,q.id desc),'[]'::jsonb) into result from (
  select o.id,o.submitted,r.expires,o.start_ms,e.revision + (e.state='PENDING' and r.expires<=as_of)::int revision,
   filter_state state,left(r.evidence#>>'{reviewed,people,first}',80) participant,
   r.evidence#>>'{assignment,service_name}' service,r.evidence#>>'{assignment,staff_name}' practitioner,
   r.evidence#>>'{assignment,location_name}' location,r.evidence#>>'{assignment,location_timezone}' zone
  from reserve_internal.guest_operations o join reserve_internal.booking_requests r on r.id=o.id
  cross join lateral(select state,revision from reserve_internal.booking_request_events where id=o.id order by revision desc limit 1)e
  where o.tenant_id=target and o.appointment_id is null and (before_id is null or (o.submitted,o.id)<(before_time,before_id))
  and (case when e.state='PENDING' and r.expires<=as_of then 'EXPIRED' else e.state::text end)=filter_state
  order by o.submitted desc,o.id desc limit 26) q;
 return jsonb_build_object('items',case when jsonb_array_length(result)=26 then result-25 else result end,'more',jsonb_array_length(result)=26);
end$$;

create function reserve_internal.request_detail(target uuid,request_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb; as_of timestamptz:=reserve_internal.guest_time();
begin
 if not reserve_internal.request_allowed(target,'requests.read') then raise exception using errcode='PT403',message='unauthorized'; end if;
 select jsonb_build_object('id',o.id,'submitted',o.submitted,'expires',r.expires,'start_ms',o.start_ms,
  'state',case when e.state='PENDING' and r.expires<=as_of then 'EXPIRED' else e.state::text end,
  'revision',e.revision+(e.state='PENDING' and r.expires<=as_of)::int,
  'participant',concat_ws(' ',r.evidence#>>'{reviewed,people,first}',r.evidence#>>'{reviewed,people,last}'),
  'verified_email',case when reserve_internal.has_capability(target,'customers.read_all') then r.evidence#>>'{reviewed,people,email}' end,
  'verification','email_possession','respondent','self','assignment',r.evidence->'assignment','terms',r.evidence#>'{reviewed,terms}',
  'questions',r.evidence#>'{requirements,items}','responses',r.evidence#>'{reviewed,answers}',
  'appointment',case when reserve_internal.has_capability(target,'appointments.read_all') then d.appointment_id end,
  'can_accept',e.state='PENDING' and r.expires>as_of and reserve_internal.request_allowed(target,'requests.accept'),
  'can_decline',e.state='PENDING' and r.expires>as_of and reserve_internal.request_allowed(target,'requests.decline'))
 into result from reserve_internal.guest_operations o join reserve_internal.booking_requests r on r.id=o.id
 cross join lateral(select state,revision from reserve_internal.booking_request_events where id=o.id order by revision desc limit 1)e
 left join reserve_internal.request_decisions d on d.request_id=o.id where o.tenant_id=target and o.id=request_detail.request_id;
 if result is null then raise exception using errcode='PT404',message='request_unavailable'; end if;
 return result;
end$$;

create function reserve_internal.check_request_offer(o reserve_internal.guest_operations,r reserve_internal.booking_requests)
returns void language plpgsql volatile security invoker set search_path='' as $$
declare ctx jsonb; a reserve_internal.booking_assignment; policy jsonb;
begin
 policy:=reserve_internal.booking_admission(o.tenant_id,o.service);
 if policy->>'effective' is distinct from 'APPROVAL_REQUIRED' or (policy->>'revision')::int is distinct from o.admission
 then raise exception using errcode='PT409',message='admission_changed'; end if;
 ctx:=reserve_internal.request_public_context(o.tenant_id,o.slug,o.generation,o.service,r.location_id,r.staff_id);
 if ctx is null then raise exception using errcode='PT409',message='publication_unavailable'; end if;
 if ctx->'form' is distinct from r.evidence->'requirements' then raise exception using errcode='PT409',message='requirements_changed'; end if;
 if ctx->'terms' is distinct from r.evidence#>'{reviewed,terms}' then raise exception using errcode='PT409',message='terms_changed'; end if;
 a:=reserve_internal.request_assignment(o.tenant_id,o.service,r.location_id,r.staff_id,o.start_ms);
 if to_jsonb(a) is distinct from r.evidence->'assignment' then raise exception using errcode='PT409',message='assignment_changed'; end if;
 if not reserve_internal.guest_limits(o.tenant_id,o.guest,o.contact,o.duplicate_signal,true,o.id,reserve_internal.guest_time())
 then raise exception using errcode='PT409',message='public_limit'; end if;
end$$;

create function reserve_internal.request_decision(target uuid,request_id uuid,expected integer,decision text,reason text,operation uuid,action text,review text)
returns jsonb language plpgsql volatile security definer set search_path='' set lock_timeout='1500ms' as $$
declare actor_id uuid:=reserve_internal.schedule_actor(); member uuid:=reserve_internal.current_membership_id(target);
 o reserve_internal.guest_operations; r reserve_internal.booking_requests; d reserve_internal.request_decisions;
 e reserve_internal.booking_request_events; stamp text; booking uuid; ref text; at_time timestamptz; a reserve_internal.booking_assignment;
 person uuid; who jsonb; item jsonb; response jsonb; label text;
begin
 if decision is null or decision not in ('ACCEPTED','DECLINED') or expected is distinct from 1 or operation is null or request_id is null
 or action is null or action not in ('review','commit','receipt')
 or (decision='ACCEPTED' and reason is not null) or (decision='DECLINED' and (reason is null or reason not in ('unavailable_time','cannot_accommodate','duplicate','other')))
 then raise exception using errcode='PT400',message='invalid_request'; end if;
 if not (reserve_internal.request_allowed(target,'requests.read') and reserve_internal.request_allowed(target,case decision when 'ACCEPTED' then 'requests.accept' else 'requests.decline' end))
 then raise exception using errcode='PT403',message='unauthorized'; end if;
 select * into o from reserve_internal.guest_operations where tenant_id=target and id=request_id and appointment_id is null;
 if not found then raise exception using errcode='PT404',message='request_unavailable'; end if;
 stamp:=reserve_internal.request_stamp(jsonb_build_array('request-decision-v1',target,actor_id,member,operation,request_id,expected,decision,reason,encode(o.fingerprint,'hex')));
 if action<>'review' and review is distinct from stamp then raise exception using errcode='PT409',message='review_mismatch'; end if;
 select * into d from reserve_internal.request_decisions x where x.tenant_id=target and x.actor=actor_id and x.operation=request_decision.operation;
 if found then
  if d.proof<>stamp then raise exception using errcode='PT409',message='request_conflict';end if;
 elsif action='receipt' then return jsonb_build_object('recorded',false);
 else
  if action='commit' then
   if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable';end if;
   update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
   if not found then raise exception using errcode='PT409',message='source_unavailable';end if;
   select * into strict r from reserve_internal.booking_requests where id=o.id for update;
  else select * into strict r from reserve_internal.booking_requests where id=o.id; end if;
  select * into strict e from reserve_internal.booking_request_events where id=o.id order by revision desc limit 1;
  if e.state<>'PENDING' then raise exception using errcode='PT409',message='stale_revision';end if;
  if r.expires<=reserve_internal.guest_time() then raise exception using errcode='PT409',message='request_expired';end if;
  if decision='ACCEPTED' then perform reserve_internal.check_request_offer(o,r);end if;
  if action='review' then return jsonb_build_object('id',o.id,'revision',1,'decision',decision,'reason',reason,'operation',operation,
   'review',stamp,'assignment',r.evidence->'assignment','terms',r.evidence#>'{reviewed,terms}','expires',r.expires);end if;
  at_time:=reserve_internal.guest_time();
  if at_time>=r.expires then raise exception using errcode='PT409',message='request_expired';end if;
  if decision='ACCEPTED' then booking:=gen_random_uuid();ref:='VR-'||upper(left(replace(booking::text,'-',''),18));end if;
  insert into reserve_internal.request_decisions values(target,o.id,2,decision::reserve_internal.booking_request_state,reason,actor_id,member,operation,stamp,at_time,booking,ref,pg_current_xact_id()) returning * into d;
  if booking is not null then
   insert into reserve_internal.public_booking_principals(tenant_id,id,reviewed_service,admission_revision) values(target,o.actor,o.service,o.admission);
   who:=r.evidence#>'{reviewed,people}';
   person:=reserve_internal.new_unverified_customer(target,who->>'first',who->>'last',who->>'email',null);
   a:=jsonb_populate_record(null::reserve_internal.booking_assignment,r.evidence->'assignment');
   insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,booking_source,action_source,actor_user_id,origin_principal_id,
    revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
   values(booking,target,ref,a.staff_id,o.service,a.location_id,'SCHEDULED','NOT_REQUIRED','PUBLIC_BOOKING','ADMIN',actor_id,o.actor,1,
    a.service_name,a.staff_name,a.location_name,a.practitioner_timezone,a.location_timezone,a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes,a.notice_minutes,a.horizon_days,a.grid_minutes,o.start_ms);
   insert into reserve_internal.booking_participants values(target,booking,person,'PRIMARY');
   label:=concat_ws(' ',who->>'first',who->>'last');
   insert into reserve_internal.booking_people_context values(target,booking,person,person,null,'email',who->>'email',label,label);
   for item in select value from jsonb_array_elements(r.evidence#>'{requirements,items}') loop
    response:=r.evidence#>array['reviewed','answers','item_'||(item->>'id')||'_'||(item->>'revision')];
    if response is null then continue; end if;
    if item->>'family'='question' then
     insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,captured_at,channel)
      values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,response,o.submitted,'customer_booking');
    else
     insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,captured_at,channel)
      values(target,booking,(item->>'id')::uuid,(item->>'revision')::int,response::boolean,o.submitted,'customer_booking');
    end if;
   end loop;
   insert into reserve_internal.appointment_outbox(tenant_id,appointment_id,event_type,revision) values(target,booking,'appointment.created',1);
  end if;
  insert into reserve_internal.booking_request_events values(o.id,2,d.state,at_time);
 end if;
 return jsonb_build_object('recorded',true,'operation',d.operation,'id',d.request_id,'revision',d.revision,'decision',d.state,'reason',d.reason,
 'appointment',d.appointment_id,'reference',d.reference,'actor',d.actor,'membership',d.membership,'at',d.decided_at);
exception when unique_violation or exclusion_violation then raise exception using errcode='40001',message='retry_transaction';
end$$;

create function reserve_internal.confirm_request_terminal() returns trigger language plpgsql security definer set search_path='' as $$
declare d reserve_internal.request_decisions; o reserve_internal.guest_operations; r reserve_internal.booking_requests;
begin
 if new.state not in ('ACCEPTED','DECLINED') then return null; end if;
 select * into strict d from reserve_internal.request_decisions where request_id=new.id and state=new.state and transaction_id=pg_current_xact_id();
 select * into strict r from reserve_internal.booking_requests where id=new.id;
 if reserve_internal.guest_time()>=r.expires then raise exception using errcode='PT409',message='request_expired'; end if;
 if new.state='ACCEPTED' then
  select * into strict o from reserve_internal.guest_operations where id=new.id;
  if not reserve_internal.conversion_matches(o.tenant_id,o.actor,o.service,o.admission,null,null,null)
    or reserve_internal.request_public_context(o.tenant_id,o.slug,o.generation,o.service,r.location_id,r.staff_id) is null
  then raise exception using errcode='PT409',message='publication_unavailable';end if;
 end if;
 return null;
end$$;
create constraint trigger confirm_request_terminal after insert on reserve_internal.booking_request_events
 deferrable initially deferred for each row execute function reserve_internal.confirm_request_terminal();

alter function reserve_internal.request_allowed(uuid,text) owner to reserve_request_executor;
revoke all on function reserve_internal.request_allowed(uuid,text) from public,anon,authenticated,service_role;
alter function reserve_internal.conversion_matches(uuid,uuid,uuid,integer,uuid,uuid,bigint) owner to reserve_request_executor;
revoke all on function reserve_internal.conversion_matches(uuid,uuid,uuid,integer,uuid,uuid,bigint) from public,anon,authenticated,service_role;
alter function reserve_internal.check_request_offer(reserve_internal.guest_operations,reserve_internal.booking_requests) owner to reserve_request_executor;
revoke all on function reserve_internal.check_request_offer(reserve_internal.guest_operations,reserve_internal.booking_requests) from public,anon,authenticated,service_role;
alter function reserve_internal.confirm_request_terminal() owner to reserve_request_executor;
revoke all on function reserve_internal.confirm_request_terminal() from public,anon,authenticated,service_role;
alter function reserve_internal.request_queue(uuid,text,timestamptz,uuid) owner to reserve_request_executor;
revoke all on function reserve_internal.request_queue(uuid,text,timestamptz,uuid) from public,anon,authenticated,service_role;
alter function reserve_internal.request_detail(uuid,uuid) owner to reserve_request_executor;
revoke all on function reserve_internal.request_detail(uuid,uuid) from public,anon,authenticated,service_role;
alter function reserve_internal.request_decision(uuid,uuid,integer,text,text,uuid,text,text) owner to reserve_request_executor;
revoke all on function reserve_internal.request_decision(uuid,uuid,integer,text,text,uuid,text,text) from public,anon,authenticated,service_role;
create function public.reserve_request_queue(target uuid,filter_state text,before_time timestamptz,before_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.request_queue(target,filter_state,before_time,before_id)
$$;
revoke all on function public.reserve_request_queue(uuid,text,timestamptz,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_request_queue(uuid,text,timestamptz,uuid),reserve_internal.request_queue(uuid,text,timestamptz,uuid) to authenticated;
create function public.reserve_request_detail(target uuid,request_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.request_detail(target,request_id)
$$;
revoke all on function public.reserve_request_detail(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_request_detail(uuid,uuid),reserve_internal.request_detail(uuid,uuid) to authenticated;
create function public.reserve_request_decision(target uuid,request_id uuid,expected integer,decision text,reason text,operation uuid,action text,review text) returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
 select reserve_internal.request_decision(target,request_id,expected,decision,reason,operation,action,review)
$$;
revoke all on function public.reserve_request_decision(uuid,uuid,integer,text,text,uuid,text,text) from public,anon,authenticated,service_role;
grant execute on function public.reserve_request_decision(uuid,uuid,integer,text,text,uuid,text,text),reserve_internal.request_decision(uuid,uuid,integer,text,text,uuid,text,text) to authenticated;
revoke create on schema reserve_internal from reserve_request_executor,reserve_booking_executor,reserve_guest_executor,reserve_admission_reader,reserve_workspace_reader;
revoke reserve_request_executor,reserve_booking_executor,reserve_guest_executor,reserve_admission_reader,reserve_workspace_reader from postgres;
notify pgrst,'reload schema';
commit;
