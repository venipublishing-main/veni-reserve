-- Installed exclusively into the disposable catalogue fixture after ledger v53.
begin;
grant reserve_guest_executor,reserve_sample_commit_executor to postgres;
create role reserve_sample_guest_delivery login noinherit nobypassrls connection limit 2;
alter role reserve_sample_guest_delivery set statement_timeout='5s';
alter role reserve_sample_commit_transport set statement_timeout='5s';
grant usage on schema reserve_sample to reserve_sample_guest_delivery;
grant usage,create on schema reserve_sample to reserve_sample_commit_executor;
grant execute on function reserve_internal.guest_attempt(uuid,text),reserve_internal.guest_issue(uuid,text,text,text),
 reserve_internal.guest_verify(uuid,text,text,text,uuid,text),reserve_internal.guest_begin(uuid,text,uuid,uuid,text,jsonb,text,uuid,jsonb),
 reserve_internal.guest_origin(text,uuid,text),reserve_internal.guest_finish(uuid,jsonb,jsonb,jsonb),reserve_internal.guest_receipt(text,uuid,text,integer,jsonb),reserve_internal.guest_cleanup()
 to reserve_sample_commit_executor;

create table reserve_sample.guest_permits(id bytea primary key,command_hash bytea not null,expires timestamptz not null);
create index on reserve_sample.guest_permits(expires);
alter table reserve_sample.guest_permits enable row level security;
revoke all on reserve_sample.guest_permits from public,anon,authenticated,service_role;
grant select,insert,delete on reserve_sample.guest_permits to reserve_sample_commit_executor;
create policy guest_permit on reserve_sample.guest_permits to reserve_sample_commit_executor using(true) with check(true);

create table reserve_sample.guest_reviews(
  id uuid primary key, site text not null, credential bytea not null, sealed bytea not null, expires timestamptz not null);
create index on reserve_sample.guest_reviews(expires);
alter table reserve_sample.guest_reviews enable row level security;
revoke all on reserve_sample.guest_reviews from public,anon,authenticated,service_role;
grant select,insert,delete on reserve_sample.guest_reviews to reserve_sample_commit_executor;
create policy sealed_review on reserve_sample.guest_reviews to reserve_sample_commit_executor using(true) with check(true);

create function reserve_sample.guest_traffic(site text,identity text) returns boolean language sql volatile security definer set search_path='' set lock_timeout='800ms' as $$
 select reserve_internal.guest_attempt(t,case when t is not null then identity end) from (select (select tenant_id from reserve_sample.publication where slug=site) t) context
$$;
create function reserve_sample.guest_send(site text,version uuid,service uuid,identity text,email text,kind text) returns jsonb
language plpgsql volatile security definer set search_path='' set lock_timeout='800ms' as $$
declare business uuid;
begin
 select tenant_id into business from reserve_sample.publication p where p.slug=site and p.version=guest_send.version;
 if not reserve_internal.guest_attempt(business,identity) or business is null then return null;end if;
 if reserve_sample.catalogue(site,version,null,null,null,false) is null or
  reserve_internal.booking_admission(business,service)->>'effective' is distinct from kind then return null;end if;
 return reserve_internal.guest_issue(business,identity,email,kind);
end$$;
-- Every permit is issued in its own committed transaction. A rejected business
-- operation can roll back independently. Only a hash of the command is stored.
create function reserve_sample.guest_permit(site text,identity text,action text,args jsonb) returns text
language plpgsql volatile security definer set search_path='' set lock_timeout='800ms' as $$
declare business uuid; secret text;
begin
 select tenant_id into business from reserve_sample.publication where slug=site;
 if action not in ('verify','prepare','commit','recover','withdraw','retire','resume','retry') or octet_length(args::text)>32768 or
  identity is null or identity !~ '^[a-f0-9]{64}$' then return null;end if;
 if action in ('recover','withdraw','commit','retry','resume','retire') then
  select coalesce(reserve_internal.guest_origin(site,(args->>'key')::uuid,args->>'secret'),
    (select r.tenant_id from reserve_internal.public_booking_receipts r where r.slug=site and r.request_key=(args->>'key')::uuid
      and r.credential_hash=sha256(convert_to(args->>'secret','UTF8')) and r.recovery_until>statement_timestamp() limit 1),
    business) into business;
 end if;
 if not reserve_internal.guest_attempt(business,case when business is null then null else identity end) or
  (business is null and action not in ('recover','withdraw','commit','retire','resume','retry')) then return null;end if;
 delete from reserve_sample.guest_permits where id in(select id from reserve_sample.guest_permits where expires<=clock_timestamp() limit 64);
 delete from reserve_sample.guest_reviews where id in(select id from reserve_sample.guest_reviews where expires<=clock_timestamp() limit 64);
 secret:=encode(extensions.gen_random_bytes(32),'hex');
 insert into reserve_sample.guest_permits values(sha256(convert_to(secret,'UTF8')),
 sha256(convert_to(jsonb_build_array(site,identity,action,args)::text,'UTF8')),clock_timestamp()+interval '30 seconds');
 return secret;
end$$;
create function reserve_sample.guest_dispatch(site text,identity text,action text,args jsonb,permit text) returns jsonb
language plpgsql volatile security definer set search_path='' set lock_timeout='1s' as $$
declare business uuid; result jsonb; op uuid:=(args->>'key')::uuid; secret text:=args->>'secret'; actor uuid:=(args->>'actor')::uuid; original jsonb; envelope bytea; prior jsonb;
begin
 delete from reserve_sample.guest_permits where id=sha256(convert_to(permit,'UTF8')) and expires>clock_timestamp()
 and command_hash=sha256(convert_to(jsonb_build_array(site,identity,action,args)::text,'UTF8'));
 if not found then return jsonb_build_object('denied','practice_contact');end if;
 begin
  case action
  when 'verify' then
   select tenant_id into business from reserve_sample.publication where slug=site and version=(args->>'version')::uuid;
   result:=to_jsonb(reserve_internal.guest_verify(business,identity,args->>'email',args->>'kind',(args->>'challenge')::uuid,args->>'code'));
  when 'prepare' then
   result:=reserve_sample.prepare_booking(site,actor,op,secret,args->'request');
   original:=jsonb_build_object('actor',actor,'request',args->'request','ticket',result,'proof',coalesce(args->'proof','{}')||jsonb_build_object('identity',identity));
   insert into reserve_sample.guest_reviews values(op,site,sha256(convert_to(secret,'UTF8')),extensions.pgp_sym_encrypt(original::text,secret),
    least(clock_timestamp()+interval '10 minutes',to_timestamp((result->>'deadline')::bigint),to_timestamp((args->>'until')::bigint/1000.0)));
  when 'commit','retry','retire','resume' then
   perform pg_advisory_xact_lock(hashtextextended(op::text||secret,54));
   prior:=coalesce(reserve_sample.recover_booking(site,op,secret),reserve_internal.guest_receipt(site,op,secret,null,args->'request'));
   select sealed into envelope from reserve_sample.guest_reviews r where r.id=op and r.site=guest_dispatch.site and credential=sha256(convert_to(secret,'UTF8')) and expires>clock_timestamp();
   if action='retire' then
    delete from reserve_sample.guest_reviews r where id=op and r.site=guest_dispatch.site and credential=sha256(convert_to(secret,'UTF8'));result:=prior;
   elsif action='resume' then result:=to_jsonb(envelope is not null);
   elsif prior is not null and action='retry' then result:=prior;
   elsif prior is not null then
    -- The instant receipt verifies its own fingerprint inside the original writer.
    result:=reserve_sample.commit_booking(site,actor,op,secret,args->'request',args->'ticket');
   else
    if envelope is null then raise exception using errcode='P5400',message='verification_required';end if;
    original:=extensions.pgp_sym_decrypt(envelope,secret)::jsonb;
    if action='commit' and (original->'request',original->'actor',original->'ticket') is distinct from (args->'request',args->'actor',args->'ticket')
     then raise exception using errcode='P5400',message='idempotency_conflict';end if;
    result:=reserve_sample.commit_booking(site,(original->>'actor')::uuid,op,secret,original->'request',
     jsonb_set(original->'ticket','{proof}',original->'proof'));
    delete from reserve_sample.guest_reviews where id=op;
   end if;
  when 'recover' then result:=coalesce(reserve_sample.recover_booking(site,op,secret),reserve_internal.guest_receipt(site,op,secret,null));
  when 'withdraw' then result:=reserve_internal.guest_receipt(site,op,secret,(args->>'expected')::int);
  else raise exception 'Invalid command';
  end case;
 exception when sqlstate 'P5400' then return jsonb_build_object('denied',sqlerrm);
 when exclusion_violation or sqlstate 'PT409' then return jsonb_build_object('denied','stale_time');
 end;
 return jsonb_build_object('value',result);
end$$;
create function reserve_sample.confirm_request_publication() returns trigger language plpgsql security definer set search_path='' as $$
declare p jsonb:=new.evidence->'reviewed'; site text;
begin
 select slug into site from reserve_sample.publication where tenant_id=new.tenant_id and version=(p->>'version')::uuid;
 if site is null or reserve_sample.catalogue(site,(p->>'version')::uuid,(p->>'service')::uuid,new.location_id,new.staff_id,false) is null
 or reserve_internal.booking_admission(new.tenant_id,(p->>'service')::uuid)->'revision' is distinct from p->'admission'
 then raise exception using errcode='P5400',message='authority_unavailable';end if;
 return null;
end$$;
create constraint trigger confirm_request_publication after insert on reserve_internal.booking_requests deferrable initially deferred for each row execute function reserve_sample.confirm_request_publication();
create function reserve_sample.guest_maintenance() returns void language sql volatile security definer set search_path='' as $$
 delete from reserve_sample.guest_reviews where id in(select id from reserve_sample.guest_reviews where expires<=clock_timestamp() limit 256);
 delete from reserve_sample.guest_permits where id in(select id from reserve_sample.guest_permits where expires<=clock_timestamp() limit 256);
 select reserve_internal.guest_cleanup()
$$;
do $$declare f regprocedure;begin
 foreach f in array array['reserve_sample.guest_traffic(text,text)'::regprocedure,'reserve_sample.guest_send(text,uuid,uuid,text,text,text)'::regprocedure,
 'reserve_sample.guest_permit(text,text,text,jsonb)'::regprocedure,'reserve_sample.guest_dispatch(text,text,text,jsonb,text)'::regprocedure,
 'reserve_sample.guest_maintenance()'::regprocedure,'reserve_sample.confirm_request_publication()'::regprocedure] loop
 execute format('alter function %s owner to reserve_sample_commit_executor',f);
 execute format('revoke all on function %s from public,anon,authenticated,service_role',f);
 end loop;
end$$;
grant execute on function reserve_sample.guest_traffic(text,text),reserve_sample.guest_permit(text,text,text,jsonb),reserve_sample.guest_dispatch(text,text,text,jsonb,text) to reserve_sample_commit_transport;
grant execute on function reserve_sample.guest_send(text,uuid,uuid,text,text,text),reserve_sample.guest_maintenance() to reserve_sample_guest_delivery;
revoke execute on function reserve_sample.prepare_booking(text,uuid,uuid,text,jsonb),reserve_sample.commit_booking(text,uuid,uuid,text,jsonb,jsonb),reserve_sample.recover_booking(text,uuid,text) from reserve_sample_commit_transport;
revoke create on schema reserve_sample from reserve_sample_commit_executor;
revoke reserve_guest_executor,reserve_sample_commit_executor from postgres;
commit;