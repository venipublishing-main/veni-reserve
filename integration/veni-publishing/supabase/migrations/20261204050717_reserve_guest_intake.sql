-- Website-owned forward candidate, following the v52 admission ledger.
begin;
create role reserve_guest_executor nologin noinherit nobypassrls;
grant reserve_guest_executor,reserve_public_scope_reader,reserve_admission_reader to postgres;
grant usage,create on schema reserve_internal to reserve_guest_executor;
grant usage on schema extensions to reserve_guest_executor;
grant execute on function reserve_internal.booking_admission(uuid,uuid) to reserve_guest_executor;

create table reserve_internal.guest_key(singleton boolean primary key check(singleton), secret bytea not null);
insert into reserve_internal.guest_key values(true,extensions.gen_random_bytes(32));
-- Fixed hash slots bound cardinality even as guests and contacts change. Collisions share a limit.
create table reserve_internal.guest_windows(kind text not null,slot integer not null check(slot between 0 and 65535),
  hits timestamptz[] not null, touched timestamptz not null,primary key(kind,slot));
create index guest_window_retention on reserve_internal.guest_windows(touched);
create table reserve_internal.guest_challenges(
  id uuid primary key default gen_random_uuid(), tenant_id uuid not null references reserve.tenants(id),
  guest bytea not null, contact bytea not null, purpose text not null check(purpose in ('INSTANT','APPROVAL_REQUIRED')),
  code_hash bytea, proof_hash bytea, guesses smallint not null default 0 check(guesses between 0 and 5),
  expires timestamptz not null);
create index guest_challenge_retention on reserve_internal.guest_challenges(expires);
create table reserve_internal.guest_operations(
  id uuid primary key, tenant_id uuid not null references reserve.tenants(id), slug text not null,
  actor uuid not null, guest bytea not null, contact bytea not null, proof_id uuid not null unique,
  credential_hash bytea not null, fingerprint bytea not null, duplicate_signal bytea not null,
  generation uuid not null, admission integer not null, service uuid not null, start_ms bigint not null,
  appointment_id uuid, transaction_id xid8 not null unique, submitted timestamptz not null,
  unique(tenant_id,id),foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id) deferrable initially deferred,
  foreign key(tenant_id,admission) references reserve_internal.booking_admission_changes(tenant_id,revision));
create index guest_daily on reserve_internal.guest_operations(tenant_id,submitted);
create index guest_contact on reserve_internal.guest_operations(tenant_id,contact);
create index guest_identity on reserve_internal.guest_operations(tenant_id,guest);
create index guest_duplicates on reserve_internal.guest_operations(tenant_id,duplicate_signal);
create table reserve_internal.booking_requests(
  tenant_id uuid not null,id uuid primary key,location_id uuid not null,staff_id uuid not null,
  evidence jsonb not null,expires timestamptz not null,foreign key(tenant_id,id) references reserve_internal.guest_operations(tenant_id,id),
  foreign key(tenant_id,location_id) references reserve_internal.locations(tenant_id,id),
  foreign key(tenant_id,staff_id) references reserve_internal.staff_members(tenant_id,id));
create index guest_request_expiry on reserve_internal.booking_requests(expires);
create type reserve_internal.booking_request_state as enum('PENDING','WITHDRAWN','EXPIRED','ACCEPTED','DECLINED');
create table reserve_internal.booking_request_events(
  id uuid not null references reserve_internal.booking_requests(id),revision integer not null,
  state reserve_internal.booking_request_state not null,at timestamptz not null,primary key(id,revision),
  check((revision=1 and state='PENDING') or (revision=2 and state in ('WITHDRAWN','EXPIRED'))));
do $$declare rel text;begin
 foreach rel in array array['guest_key','guest_windows','guest_challenges','guest_operations','booking_requests','booking_request_events'] loop
  execute format('alter table reserve_internal.%I enable row level security',rel);
  execute format('revoke all on reserve_internal.%I from public,anon,authenticated,service_role',rel);
  execute format('create policy guest_internal on reserve_internal.%I to reserve_guest_executor using(true) with check(true)',rel);
  execute format('grant select on reserve_internal.%I to reserve_guest_executor',rel);
 end loop;
 foreach rel in array array['guest_operations','booking_requests','booking_request_events'] loop
  execute format('grant insert on reserve_internal.%I to reserve_guest_executor',rel);
  execute format('create trigger immutable_guest_evidence before update or delete or truncate on reserve_internal.%I for each statement execute function reserve_internal.reject_mutation()',rel);
 end loop;
end$$;
grant update(expires) on reserve_internal.booking_requests to reserve_guest_executor;
grant insert,update,delete on reserve_internal.guest_windows,reserve_internal.guest_challenges to reserve_guest_executor;
grant select(tenant_id,id,start_ms,status) on reserve_internal.appointments to reserve_guest_executor;
create policy guest_quota on reserve_internal.appointments for select to reserve_guest_executor using(booking_source='PUBLIC_BOOKING');
grant select(tenant_id,generation),update(generation) on reserve_internal.operator_booking_gates to reserve_guest_executor;
create policy guest_fence_read on reserve_internal.operator_booking_gates for select to reserve_guest_executor using(true);
create policy guest_fence_write on reserve_internal.operator_booking_gates for update to reserve_guest_executor using(true) with check(true);

create function reserve_internal.guest_time() returns timestamptz language sql volatile set search_path='' as $$ select clock_timestamp() $$;
create function reserve_internal.guest_digest(domain text,t uuid,value text) returns bytea
language sql stable strict security definer set search_path='' as $$
 select extensions.hmac(convert_to(jsonb_build_array(domain,t,value)::text,'UTF8'),secret,'sha256') from reserve_internal.guest_key
$$;
create function reserve_internal.guest_hit(label text, signal bytea, span interval, maximum integer) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare slot_id int:=get_byte(signal,0)*256+get_byte(signal,1); recent timestamptz[]; instant timestamptz;
begin
 insert into reserve_internal.guest_windows values(label,slot_id,'{}',clock_timestamp()) on conflict do nothing;
 select hits into strict recent from reserve_internal.guest_windows where kind=label and slot=slot_id for update;
 instant:=clock_timestamp();
 select coalesce(array_agg(x),'{}') into recent from unnest(recent) x where x>instant-span;
 if cardinality(recent)>=maximum then return false;end if;
 update reserve_internal.guest_windows set hits=array_append(recent,instant),touched=instant where kind=label and slot=slot_id;
 return true;
end$$;
create function reserve_internal.guest_attempt(t uuid,identity text) returns boolean language plpgsql volatile security definer set search_path='' as $$
begin
 if not reserve_internal.guest_hit('global',decode('0000','hex'),interval '1 minute',300) then return false; end if;
 if t is null then return identity is null;end if;
 if not reserve_internal.guest_hit('tenant',sha256(uuid_send(t)),interval '1 minute',60) then return false;end if;
 if identity is null then return true;end if;
 if identity !~ '^[a-f0-9]{64}$' then return false;end if;
 return reserve_internal.guest_hit('guest',reserve_internal.guest_digest('guest',t,identity),interval '10 minutes',10);
end$$;
create function reserve_internal.guest_issue(t uuid, identity text, address text, purpose text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare contact_id bytea:=reserve_internal.guest_digest('email',t,lower(btrim(address)));
 challenge uuid:=gen_random_uuid(); code text:=upper(encode(extensions.gen_random_bytes(5),'hex'));
begin
 if identity !~ '^[a-f0-9]{64}$' or address is null or octet_length(address)>254 or address !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
  or purpose not in ('INSTANT','APPROVAL_REQUIRED') then return null;end if;
 if not reserve_internal.guest_hit('send',contact_id,interval '1 hour',3) then return null;end if;
 delete from reserve_internal.guest_challenges where id in(select id from reserve_internal.guest_challenges where expires<=reserve_internal.guest_time() order by expires limit 8 for update skip locked);
 insert into reserve_internal.guest_challenges(id,tenant_id,guest,contact,purpose,code_hash,expires) values(challenge,t,
  reserve_internal.guest_digest('guest',t,identity),contact_id,purpose,reserve_internal.guest_digest('code',challenge,code),reserve_internal.guest_time()+interval '10 minutes');
 return jsonb_build_object('challenge',challenge,'code',code);
end$$;
create function reserve_internal.guest_verify(t uuid,identity text,address text,purpose text,challenge uuid,code text) returns text
language plpgsql volatile security definer set search_path='' as $$
declare c reserve_internal.guest_challenges; secret text;
begin
 select * into c from reserve_internal.guest_challenges where id=challenge and tenant_id=t and guest=reserve_internal.guest_digest('guest',t,identity)
 and contact=reserve_internal.guest_digest('email',t,lower(btrim(address))) and guest_challenges.purpose=guest_verify.purpose for update;
 if not found or c.code_hash is null or c.expires<=reserve_internal.guest_time() or c.guesses>=5 then return null;end if;
 if c.code_hash is distinct from reserve_internal.guest_digest('code',challenge,upper(left(code,32))) then
  update reserve_internal.guest_challenges set guesses=guesses+1,code_hash=case when guesses=4 then null else code_hash end where id=challenge;return null;
 end if;
 secret:=encode(extensions.gen_random_bytes(32),'hex');
 update reserve_internal.guest_challenges set code_hash=null,proof_hash=sha256(convert_to(secret,'UTF8')) where id=challenge;
 return secret;
end$$;

create function reserve_internal.guest_begin(t uuid, slug text,actor uuid,op uuid,recovery text,p jsonb,kind text,booking uuid,proof jsonb)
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
 with live as (
  select o.*,case when o.appointment_id is null then r.expires>epoch and not exists(select from reserve_internal.booking_request_events e where e.id=o.id and e.revision>1)
   else a.status in ('SCHEDULED','CHECKED_IN','IN_PROGRESS') and a.start_ms>extract(epoch from epoch)*1000 end as active
  from reserve_internal.guest_operations o left join reserve_internal.booking_requests r on r.id=o.id
  left join reserve_internal.appointments a on a.tenant_id=t and a.id=o.appointment_id where o.tenant_id=t)
 select count(*) filter(where appointment_id is null) as pending,
 count(*) filter(where guest=c.guest and (appointment_id is null)=(booking is null)) as by_guest,
 count(*) filter(where contact=c.contact and (appointment_id is null)=(booking is null)) as by_contact,
 bool_or(duplicate_signal=duplicate_key) as duplicate from live where active into counts;
 if counts.duplicate or (booking is null and counts.pending>=50) or greatest(counts.by_guest,counts.by_contact)>=(case when booking is null then 2 else 3 end)
 then raise exception using errcode='P5400',message='practice_contact';end if;
 insert into reserve_internal.guest_operations values(op,t,slug,actor,c.guest,c.contact,c.id,sha256(convert_to(recovery,'UTF8')),
 extensions.hmac(convert_to(p::text,'UTF8'),convert_to(recovery,'UTF8'),'sha256'),duplicate_key,(p->>'version')::uuid,(policy->>'revision')::int,
 (p->>'service')::uuid,(p->>'start')::bigint,booking,pg_current_xact_id(),epoch);
end$$;
create function reserve_internal.guest_finish(op uuid,p jsonb,form jsonb,assignment jsonb) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare o reserve_internal.guest_operations; deadline timestamptz;
begin
 select * into strict o from reserve_internal.guest_operations where id=op and transaction_id=pg_current_xact_id() and appointment_id is null;
 deadline:=least(o.submitted+interval '24 hours',to_timestamp(o.start_ms/1000.0)-make_interval(mins=>(assignment->>'notice_minutes')::int));
 if deadline<=reserve_internal.guest_time() or p->>'staff' is null or p->>'staff' is distinct from assignment->>'staff_id' then
  raise exception using errcode='P5400',message='stale_time';end if;
 insert into reserve_internal.booking_requests values(o.tenant_id,op,(p->>'location')::uuid,(p->>'staff')::uuid,
  jsonb_build_object('reviewed',p,'requirements',form,'assignment',assignment),deadline);
 insert into reserve_internal.booking_request_events values(op,1,'PENDING',o.submitted);
 return jsonb_build_object('reference',op,'state','PENDING','revision',1,'expires',deadline);
end$$;
-- Historical capability attribution survives removal or reassignment of a slug.
create function reserve_internal.guest_origin(site text,op uuid,secret text) returns uuid
language sql stable security definer set search_path='' as $$
 select tenant_id from reserve_internal.guest_operations
 where id=op and slug=site and credential_hash=sha256(convert_to(secret,'UTF8'))
 and submitted+interval '24 hours'>statement_timestamp()
$$;
create function reserve_internal.guest_receipt(slug text,op uuid,secret text,expected integer,p jsonb default null) returns jsonb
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
 return jsonb_build_object('reference',op,'state',e.state,'revision',e.revision,'expires',r.expires);
end$$;
-- The immutable event history records logical expiry at its true deadline.
create function reserve_internal.guest_cleanup() returns void language plpgsql volatile security definer set search_path='' as $$
begin
 delete from reserve_internal.guest_windows where (kind,slot) in (select kind,slot from reserve_internal.guest_windows where touched<reserve_internal.guest_time()-interval '24 hours' order by touched limit 256 for update skip locked);
 delete from reserve_internal.guest_challenges where id in (select id from reserve_internal.guest_challenges where expires<=reserve_internal.guest_time() order by expires limit 256 for update skip locked);
 insert into reserve_internal.booking_request_events
 select r.id,2,'EXPIRED',r.expires from reserve_internal.booking_requests r where r.expires<=reserve_internal.guest_time()
 and not exists(select from reserve_internal.booking_request_events e where e.id=r.id and revision=2)
 order by r.expires limit 256 for update of r skip locked on conflict do nothing;
end$$;

grant select(tenant_id,transaction_id,appointment_id) on reserve_internal.guest_operations to reserve_public_scope_reader;
create policy guest_request_scope on reserve_internal.guest_operations for select to reserve_public_scope_reader
 using(transaction_id=pg_current_xact_id_if_assigned() and appointment_id is null);
-- Reuse M4 assignment evaluation inside a provisional request transaction.
create or replace function reserve_internal.public_booking_scope(target uuid) returns boolean language sql stable security definer set search_path='' as $$
 select exists(select from reserve_internal.public_booking_principals where tenant_id=target and active_transaction=pg_current_xact_id_if_assigned())
 or exists(select from reserve_internal.guest_operations where tenant_id=target and transaction_id=pg_current_xact_id_if_assigned() and appointment_id is null)
$$;
create function reserve_internal.require_guest_operation() returns trigger language plpgsql security definer set search_path='' as $$
declare o reserve_internal.guest_operations;
begin
 select * into o from reserve_internal.guest_operations where tenant_id=new.tenant_id and transaction_id=pg_current_xact_id_if_assigned();
 if not found or o.appointment_id is null then raise exception using errcode='P5400',message='verification_required';end if;
 if tg_table_name='appointments' then
  if (new.id,new.origin_principal_id,new.service_id,new.start_ms) is distinct from (o.appointment_id,o.actor,o.service,o.start_ms) then raise exception using errcode='P5400',message='verification_required';end if;
 elsif (new.id,new.reviewed_service,new.admission_revision) is distinct from (o.actor,o.service,o.admission) then raise exception using errcode='P5400',message='verification_required';end if;
 return new;
end$$;
create trigger require_guest_operation before insert on reserve_internal.public_booking_principals for each row execute function reserve_internal.require_guest_operation();
create trigger require_guest_operation before insert on reserve_internal.appointments for each row when(new.booking_source='PUBLIC_BOOKING') execute function reserve_internal.require_guest_operation();
create function reserve_internal.guest_complete_operation() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if new.appointment_id is null and not exists(select from reserve_internal.booking_request_events where id=new.id and revision=1)
 then raise exception using errcode='P5400',message='incomplete_request';end if;
 return null;
end$$;
create constraint trigger complete_guest_operation after insert on reserve_internal.guest_operations deferrable initially deferred for each row execute function reserve_internal.guest_complete_operation();
do $$declare name text; f regprocedure;begin
 foreach name in array array['guest_time()','guest_digest(text,uuid,text)','guest_hit(text,bytea,interval,integer)','guest_attempt(uuid,text)','guest_issue(uuid,text,text,text)',
 'guest_verify(uuid,text,text,text,uuid,text)','guest_begin(uuid,text,uuid,uuid,text,jsonb,text,uuid,jsonb)','guest_finish(uuid,jsonb,jsonb,jsonb)',
 'guest_origin(text,uuid,text)','guest_receipt(text,uuid,text,integer,jsonb)','guest_cleanup()','require_guest_operation()','guest_complete_operation()'] loop
 f:=('reserve_internal.'||name)::regprocedure;
 execute format('alter function %s owner to reserve_guest_executor',f);
 execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
end$$;
revoke create on schema reserve_internal from reserve_guest_executor;
revoke reserve_guest_executor,reserve_public_scope_reader,reserve_admission_reader from postgres;
commit;
