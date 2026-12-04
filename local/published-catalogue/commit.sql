-- Disposable local installation. The migration ledger contains no publication activation.
begin;
do $$begin
  if current_setting('reserve.local_catalogue_fixture',true) is distinct from 'reserve_m32_local' then raise exception 'Local fixture required';end if;
end$$;
create role reserve_sample_commit_executor nologin noinherit nobypassrls;
create role reserve_sample_commit_transport login noinherit nobypassrls connection limit 4;
alter role reserve_sample_commit_transport set statement_timeout='6s';
alter role reserve_sample_commit_transport set lock_timeout='2s';
grant reserve_sample_commit_executor,reserve_sample_catalogue_reader,reserve_public_scope_reader,reserve_schedule_executor to postgres;
grant usage,create on schema reserve_sample to reserve_sample_commit_executor;
grant usage on schema reserve_internal,extensions to reserve_sample_commit_executor;
grant usage on schema reserve_sample to reserve_sample_commit_transport;
create table reserve_sample.booking_seal (secret bytea not null);
insert into reserve_sample.booking_seal values(extensions.gen_random_bytes(32));
alter table reserve_sample.booking_seal enable row level security;
revoke all on reserve_sample.booking_seal from public,anon,authenticated,service_role;
grant select on reserve_sample.booking_seal to reserve_sample_commit_executor;
create policy seal on reserve_sample.booking_seal for select to reserve_sample_commit_executor using(true);
grant select on reserve_sample.publication to reserve_sample_commit_executor;
create policy publication_binding on reserve_sample.publication for select to reserve_sample_commit_executor using(true);
grant reserve_booking_fence_executor to postgres;
create trigger commitment_publication_fence after insert or update or delete on reserve_sample.publication
  for each row execute function reserve_internal.advance_booking_fence();

revoke reserve_booking_fence_executor from postgres;

-- Queries inside the existing M4 resolver and the trigger-generated journal run under this scope.
grant execute on function reserve_internal.public_booking_scope(uuid),reserve_internal.resolve_booking_assignment(uuid,uuid,uuid,bigint,text,uuid,uuid),
  reserve_internal.read_service_day(uuid,uuid,uuid,uuid,date,text),reserve_internal.read_practitioner_schedule(uuid,uuid,date),
  reserve_internal.read_no_preference_day(uuid,uuid,uuid,date),reserve_internal.booking_minute_reason(jsonb,bigint,integer),
  reserve_internal.unique_booking_instant(timestamp,text),reserve_internal.wall_instants(timestamp,text),reserve_internal.consumes_capacity(reserve_internal.appointment_status),reserve_internal.operator_commit_time(),
  reserve_internal.booking_window(timestamptz,text,integer,integer),reserve_internal.new_unverified_customer(uuid,text,text,text,text)
  to reserve_sample_commit_executor;
-- Older rehearsal ledgers inline these reads in the M4 resolver. On v46 the
-- same invoker needs its two private dependencies under the existing guest RLS.
do $$begin
  if to_regprocedure('reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer)') is not null then
    grant execute on function reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer),
      reserve_internal.require_live_booking_window(bigint,text,integer,integer) to reserve_sample_commit_executor;
    if has_function_privilege('reserve_sample_commit_transport',
        'reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer)','execute')
      or has_function_privilege('reserve_sample_commit_transport',
        'reserve_internal.require_live_booking_window(bigint,text,integer,integer)','execute') then
      raise exception 'Guest transport must not execute trusted helpers';
    end if;
  end if;
end$$;
grant execute on function reserve_sample.catalogue(text,uuid,uuid,uuid,uuid,boolean),reserve_sample.form_context(text,uuid,uuid,uuid,uuid,boolean)
  to reserve_sample_commit_executor;
grant select(tenant_id,id,service_id,staff_id,status,occupied) on reserve_internal.appointments to reserve_sample_commit_executor;
grant select(tenant_id,id,name,public_display_name) on reserve_internal.staff_members to reserve_sample_commit_executor;
grant select(tenant_id,id,name,price_minor_units,currency_override) on reserve_internal.services to reserve_sample_commit_executor;
grant select(tenant_id,id,name,timezone_override) on reserve_internal.locations to reserve_sample_commit_executor;
grant select(tenant_id,timezone,default_currency) on reserve_internal.tenant_business_settings to reserve_sample_commit_executor;
grant select(tenant_id,kind,staff_id,service_id,enabled,price_override_minor_units) on reserve_internal.eligibility_links to reserve_sample_commit_executor;
grant select on reserve_internal.operator_booking_locations,reserve_internal.operator_booking_services,reserve_internal.operator_booking_policies to reserve_sample_commit_executor;
grant select(tenant_id,generation),update(generation) on reserve_internal.operator_booking_gates to reserve_sample_commit_executor;
grant select(id) on reserve_internal.customers to reserve_sample_commit_executor;
grant select,insert on reserve_internal.public_booking_receipts to reserve_sample_commit_executor;
grant insert,select on reserve_internal.public_booking_principals to reserve_sample_commit_executor;
grant update(active_transaction) on reserve_internal.public_booking_principals to reserve_sample_commit_executor;
create policy issue_actor on reserve_internal.public_booking_principals for insert to reserve_sample_commit_executor with check(active_transaction=pg_current_xact_id());
create policy active_actor on reserve_internal.public_booking_principals for select to reserve_sample_commit_executor using(active_transaction is null or active_transaction=pg_current_xact_id());
create policy end_scope on reserve_internal.public_booking_principals for update to reserve_sample_commit_executor using(active_transaction=pg_current_xact_id()) with check(active_transaction is null);
create policy recovery on reserve_internal.public_booking_receipts for select to reserve_sample_commit_executor using(true);
create policy booking_fence on reserve_internal.operator_booking_gates for update to reserve_sample_commit_executor
  using(reserve_internal.public_booking_scope(tenant_id)) with check(reserve_internal.public_booking_scope(tenant_id));
do $$declare t text;begin
  foreach t in array array['customers','appointments','staff_members','services','locations','tenant_business_settings','eligibility_links',
    'operator_booking_locations','operator_booking_services','operator_booking_policies','operator_booking_gates'] loop
    execute format('create policy public_commit_read on reserve_internal.%I for select to reserve_sample_commit_executor using(reserve_internal.public_booking_scope(tenant_id))',t);
  end loop;
  foreach t in array array['customers','customer_profiles','appointments','appointment_history','booking_participants','booking_people_context','booking_answers','booking_consent_evidence','public_booking_receipts','appointment_outbox'] loop
    execute format('grant insert on reserve_internal.%I to reserve_sample_commit_executor',t);
    execute format('create policy public_commit_insert on reserve_internal.%I for insert to reserve_sample_commit_executor with check(reserve_internal.public_booking_scope(tenant_id))',t);
  end loop;
end$$;
-- Local fixtures may move this database-owned clock to exercise genuine ticket expiry.
create function reserve_sample.submission_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select clock_timestamp()$$;
revoke all on function reserve_sample.submission_time() from public,anon,authenticated,service_role;
grant execute on function reserve_sample.submission_time() to reserve_sample_commit_executor;
-- VALIDATION_FUNCTIONS

-- Historical rehearsal ledgers predate admission. Once v52 exists this helper
-- always uses the installed canonical decision and requires an explicit grant.
create function reserve_sample.admission_for(business uuid,service uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$begin
  if to_regprocedure('reserve_internal.booking_admission(uuid,uuid)') is null then
    return '{"revision":0,"effective":"INSTANT"}';
  end if;
  return reserve_internal.booking_admission(business,service);
end$$;
create function reserve_sample.proposal_admission(slug text,version uuid,service uuid,location uuid,staff uuid,automatic boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare business uuid; policy jsonb;
begin
  if reserve_sample.catalogue(slug,version,service,location,staff,automatic) is null then return null; end if;
  select p.tenant_id into strict business from reserve_sample.publication p
    where p.slug=proposal_admission.slug and p.version=proposal_admission.version;
  policy:=reserve_sample.admission_for(business,service);
  return jsonb_build_object('revision',policy->'revision','effective',policy->'effective');
end$$;
create function reserve_sample.submission_mac(business uuid,slug text,actor uuid,key uuid,secret text,deadline bigint,p jsonb) returns text
language sql stable security invoker set search_path='' as $$
 select encode(extensions.hmac(convert_to(jsonb_build_array('public_create_v1',business,slug,actor,key,secret,deadline,p)::text,'UTF8'),s.secret,'sha256'),'hex') from reserve_sample.booking_seal s
$$;
create function reserve_sample.prepare_booking(slug text,actor uuid,key uuid,secret text,p jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare policy jsonb; business uuid;deadline bigint:=floor(extract(epoch from reserve_sample.submission_time()))+600;
begin
  perform reserve_sample.require_booking(actor is not null and key is not null and secret ~ '^[a-f0-9]{64}$' and octet_length(p::text)<=24576,'invalid_input');
  select tenant_id into business from reserve_sample.publication w where w.slug=prepare_booking.slug and w.version=(p->>'version')::uuid;
  perform reserve_sample.require_booking(business is not null and reserve_sample.catalogue(slug,(p->>'version')::uuid,(p->>'service')::uuid,(p->>'location')::uuid,(p->>'staff')::uuid,p->>'staff' is null) is not null,'authority_unavailable');
  policy:=reserve_sample.admission_for(business,(p->>'service')::uuid);
  perform reserve_sample.require_booking((policy->>'effective'='INSTANT' or (to_regclass('reserve_internal.booking_requests') is not null and policy->>'effective'='APPROVAL_REQUIRED' and p->>'staff' is not null)) and
    (to_regclass('reserve_internal.booking_requests') is null or p->>'kind'=policy->>'effective') and
    ((policy->>'revision'='0' and not (p ? 'admission')) or p->'admission'=policy->'revision'),'admission_changed');
  if policy->>'revision'='0' then
    return jsonb_build_object('business',business,'deadline',deadline,'signature',reserve_sample.submission_mac(business,slug,actor,key,secret,deadline,p));
  end if;
  return jsonb_build_object('business',business,'deadline',deadline,'revision',policy->'revision',
    'signature',reserve_sample.submission_mac(business,slug,actor,key,secret,deadline,jsonb_build_array(p,policy->'revision')));

end$$;
create function reserve_sample.recover_booking(business_slug text,key uuid,secret text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare result jsonb;
begin
  -- The next READ COMMITTED statement sees the outcome after any in-flight writer releases this lock.
  perform pg_advisory_xact_lock(hashtextextended(key::text||secret,54));
  select confirmation into result from reserve_internal.public_booking_receipts r where r.slug=business_slug and r.request_key=key
    and r.credential_hash=sha256(convert_to(secret,'UTF8')) and r.recovery_until>reserve_sample.submission_time();
  return result;
end$$;
create function reserve_sample.commit_booking(slug text,actor uuid,key uuid,secret text,p jsonb,ticket jsonb) returns jsonb
language plpgsql security definer set search_path='' as $$
declare target uuid:=(ticket->>'business')::uuid;deadline bigint:=(ticket->>'deadline')::bigint;
  version uuid:=(p->>'version')::uuid;service uuid:=(p->>'service')::uuid;location uuid:=(p->>'location')::uuid;
  staff uuid:=(p->>'staff')::uuid;start_ms bigint:=(p->>'start')::bigint;selection text:=case when staff is null then 'NO_PREFERENCE' else 'NAMED' end;
  prior reserve_internal.public_booking_receipts;finger bytea;cred bytea:=sha256(convert_to(secret,'UTF8'));
  dto jsonb;form jsonb;offering jsonb;terms jsonb;site jsonb;who jsonb:=p->'people';entry jsonb;v jsonb;
  a reserve_internal.booking_assignment;booking uuid:=gen_random_uuid();ref text:='VR-'||upper(substr(replace(booking::text,'-',''),1,20));
  person uuid;name text;result jsonb;
begin
  perform reserve_sample.require_booking(current_setting('transaction_isolation')='serializable','transaction_unavailable');
  perform reserve_sample.require_booking(secret ~ '^[a-f0-9]{64}$' and actor is not null and key is not null and octet_length(p::text)<=24576,'invalid_input');
  perform pg_advisory_xact_lock(hashtextextended(key::text||secret,54));
  finger:=extensions.hmac(convert_to(p::text,'UTF8'),convert_to(secret,'UTF8'),'sha256');
  select * into prior from reserve_internal.public_booking_receipts r where r.tenant_id=target and r.principal_id=actor and r.request_key=key;
  if found then
    perform reserve_sample.require_booking(prior.credential_hash=cred and prior.slug=slug and prior.recovery_until>reserve_sample.submission_time(),'authority_unavailable');
    perform reserve_sample.require_booking(prior.fingerprint=finger,'idempotency_conflict');return prior.confirmation;
  end if;
  if to_regclass('reserve_internal.booking_requests') is not null then
    result:=reserve_internal.guest_receipt(slug,key,secret,null,p);
    if result is not null then return result;end if;
  end if;
  perform reserve_sample.require_booking(ticket ? 'revision' or to_regprocedure('reserve_internal.booking_admission(uuid,uuid)') is null,'admission_changed');
  perform reserve_sample.require_booking(ticket->>'signature'=reserve_sample.submission_mac(target,slug,actor,key,secret,deadline,
    case when ticket ? 'revision' then jsonb_build_array(p,ticket->'revision') else p end)
    and deadline>extract(epoch from reserve_sample.submission_time()),'authority_unavailable');
  perform set_config('reserve.public_commit_scope','active',true);
  if to_regclass('reserve_internal.booking_requests') is not null then
    perform reserve_internal.guest_begin(target,slug,actor,key,secret,p,p->>'kind',case when p->>'kind'='INSTANT' then booking end,ticket->'proof');
  end if;
  if to_regclass('reserve_internal.booking_requests') is not null and p->>'kind'='APPROVAL_REQUIRED' then
    null; -- The scoped request operation supplies the M4 read authority.
  elsif to_regprocedure('reserve_internal.booking_admission(uuid,uuid)') is null then
    insert into reserve_internal.public_booking_principals(tenant_id,id,active_transaction) values(target,actor,pg_current_xact_id());
  else
    insert into reserve_internal.public_booking_principals(tenant_id,id,active_transaction,reviewed_service,admission_revision)
      values(target,actor,pg_current_xact_id(),service,(ticket->>'revision')::int);
  end if;
  update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id=target;
  perform reserve_sample.require_booking(found,'source_unavailable');
  perform reserve_sample.require_booking(exists(select from reserve_sample.publication w where w.tenant_id=target and w.slug=commit_booking.slug and w.version=(p->>'version')::uuid),'authority_unavailable');
  dto:=reserve_sample.catalogue(slug,version,service,location,staff,staff is null);
  perform reserve_sample.require_booking(dto is not null,'authority_unavailable');
  form:=reserve_sample.form_context(slug,version,service,location,staff,staff is null);
  perform reserve_sample.validate_submission(case when to_regclass('reserve_internal.booking_requests') is null then p-'admission' else p-array['admission','kind'] end,form);
  a:=reserve_internal.resolve_booking_assignment(target,service,location,start_ms,selection,staff,null);
  perform reserve_sample.require_booking((to_timestamp(start_ms/1000.0) at time zone a.location_timezone)::date::text=p->>'date','invalid_input');
  select i into strict offering from jsonb_array_elements(dto->'services') i where i->>'id'=service::text;
  select i into strict site from jsonb_array_elements(dto->'locations') i where i->>'id'=location::text;
  terms:=jsonb_build_object('minutes',offering->'minutes','price',offering->'price','zone',site->'timezone');
  perform reserve_sample.require_booking(terms=p->'terms' and (terms->>'minutes')::int=a.duration_minutes and terms#>>'{price,display}'='AMOUNT'
    and (terms#>>'{price,minor}')::bigint=a.price_minor_units and terms#>>'{price,currency}'=a.currency,'terms_changed');
  perform reserve_sample.require_booking(reserve_sample.catalogue(slug,version,service,location,staff,staff is null) is not null
    and deadline>extract(epoch from reserve_sample.submission_time()),'authority_unavailable');
  if to_regclass('reserve_internal.booking_requests') is not null and p->>'kind'='APPROVAL_REQUIRED' then
    return reserve_internal.guest_finish(key,p,form,to_jsonb(a));
  end if;
  person:=reserve_internal.new_unverified_customer(target,who->>'first',who->>'last',who->>'email',who->>'telephone');
  insert into reserve_internal.appointments(id,tenant_id,booking_ref,staff_id,service_id,location_id,status,confirmation,booking_source,action_source,actor_user_id,origin_principal_id,
    revision,service_name,staff_name,location_name,practitioner_timezone,location_timezone,price_minor_units,currency,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
    values(booking,target,ref,a.staff_id,service,location,'SCHEDULED','NOT_REQUIRED','PUBLIC_BOOKING','PUBLIC_BOOKING',null,actor,1,a.service_name,a.staff_name,a.location_name,
      a.practitioner_timezone,a.location_timezone,a.price_minor_units,a.currency,a.duration_minutes,a.buffer_before_minutes,a.buffer_after_minutes,a.notice_minutes,a.horizon_days,a.grid_minutes,start_ms);
  insert into reserve_internal.booking_participants values(target,booking,person,'PRIMARY');
  name:=(who->>'first')||' '||(who->>'last');
  insert into reserve_internal.booking_people_context values(target,booking,person,person,null,form->>'contact',who->>(form->>'contact'),name,name);
  for entry in select * from jsonb_array_elements(form->'items') loop
    v:=p->'answers'->('item_'||(entry->>'id')||'_'||(entry->>'revision'));
    if v is null then continue; end if;
    if entry->>'family'='question' then
      insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,channel)
        values(target,booking,(entry->>'id')::uuid,(entry->>'revision')::int,v,'customer_booking');
    else
      insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,channel)
        values(target,booking,(entry->>'id')::uuid,(entry->>'revision')::int,v::boolean,'customer_booking');
    end if;
  end loop;
  result:=jsonb_build_object('reference',ref,'business',dto#>>'{business,name}','service',a.service_name,'location',a.location_name,
    'staff',case when staff is null then 'No preference' else a.staff_name end,'start',start_ms,'terms',terms,'locale',dto#>>'{business,locale}');
  insert into reserve_internal.public_booking_receipts(tenant_id,principal_id,request_key,slug,generation,credential_hash,fingerprint,appointment_id,recovery_until,confirmation)
    values(target,actor,key,slug,version,cred,finger,booking,reserve_sample.submission_time()+interval '24 hours',result);
  insert into reserve_internal.appointment_outbox(tenant_id,appointment_id,event_type,revision) values(target,booking,'appointment.created',1);
  update reserve_internal.public_booking_principals set active_transaction=null where tenant_id=target and id=actor;
  perform set_config('reserve.public_commit_scope','',true);
  return result;
end$$;
-- A grant can expire while the client is waiting to finish a transaction.
create function reserve_sample.confirm_booking_authority() returns trigger
language plpgsql security definer set search_path='' as $$begin
  perform reserve_sample.require_booking(exists(select from reserve_sample.publication p where p.tenant_id=new.tenant_id
    and p.slug=new.slug and p.version=new.generation) and reserve_sample.catalogue(new.slug,new.generation,null,null,null,false) is not null,'authority_unavailable');
  return null;
end$$;
create constraint trigger confirm_booking_authority after insert on reserve_internal.public_booking_receipts
  deferrable initially deferred for each row execute function reserve_sample.confirm_booking_authority();
do $$declare f regprocedure;begin
  foreach f in array array['reserve_sample.admission_for(uuid,uuid)'::regprocedure,'reserve_sample.proposal_admission(text,uuid,uuid,uuid,uuid,boolean)'::regprocedure,'reserve_sample.confirm_booking_authority()'::regprocedure,'reserve_sample.require_booking(boolean,text)'::regprocedure,'reserve_sample.validate_booking_answers(jsonb,jsonb)'::regprocedure,'reserve_sample.validate_submission(jsonb,jsonb)'::regprocedure,
    'reserve_sample.submission_mac(uuid,text,uuid,uuid,text,bigint,jsonb)'::regprocedure,'reserve_sample.prepare_booking(text,uuid,uuid,text,jsonb)'::regprocedure,
    'reserve_sample.recover_booking(text,uuid,text)'::regprocedure,'reserve_sample.commit_booking(text,uuid,uuid,text,jsonb,jsonb)'::regprocedure] loop
    execute format('alter function %s owner to reserve_sample_commit_executor',f);
    execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
  end loop;
end$$;
grant execute on function reserve_sample.proposal_admission(text,uuid,uuid,uuid,uuid,boolean),reserve_sample.prepare_booking(text,uuid,uuid,text,jsonb),reserve_sample.commit_booking(text,uuid,uuid,text,jsonb,jsonb),
  reserve_sample.recover_booking(text,uuid,text) to reserve_sample_commit_transport;
revoke create on schema reserve_sample from reserve_sample_commit_executor;
revoke reserve_sample_commit_executor,reserve_sample_catalogue_reader,reserve_public_scope_reader,reserve_schedule_executor from postgres;
commit;
