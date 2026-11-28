-- Website-owned forward candidate after the 47-version Reserve ledger.
begin;
create role reserve_customer_registrar nologin noinherit nobypassrls;
grant reserve_customer_registrar,reserve_booking_executor,reserve_workspace_reader to postgres;
grant usage on schema reserve_internal,reserve to reserve_customer_registrar;
grant create on schema reserve_internal to reserve_customer_registrar,reserve_booking_executor;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
  reserve_internal.has_capability(uuid,text),reserve_internal.tenant_access_enabled(uuid),
  reserve_internal.new_unverified_customer(uuid,text,text,text,text) to reserve_customer_registrar;
grant select(id,status) on reserve.tenants to reserve_customer_registrar;
create policy registrar_active_business on reserve.tenants for select to reserve_customer_registrar
 using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));

create function reserve_internal.can_register_customer(target uuid) returns boolean
language sql stable security invoker set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and exists(select from reserve.tenants where id=target and status='ACTIVE')
 and reserve_internal.current_membership_id(target) is not null and reserve_internal.has_capability(target,'tenant.read')
 and reserve_internal.has_capability(target,'customers.create')
$$;

grant insert(tenant_id),select(id,tenant_id) on reserve_internal.customers to reserve_customer_registrar;
grant insert(tenant_id,customer_id,given_name,surname,email,telephone),select(tenant_id,customer_id,given_name,surname,email,telephone)
 on reserve_internal.customer_profiles to reserve_customer_registrar;
create policy registrar_customer_insert on reserve_internal.customers for insert to reserve_customer_registrar with check(reserve_internal.can_register_customer(tenant_id));
create policy registrar_customer_return on reserve_internal.customers for select to reserve_customer_registrar using(reserve_internal.can_register_customer(tenant_id));
create policy registrar_profile_insert on reserve_internal.customer_profiles for insert to reserve_customer_registrar with check(reserve_internal.can_register_customer(tenant_id));
create policy registrar_profile_review on reserve_internal.customer_profiles for select to reserve_customer_registrar using(
 reserve_internal.can_register_customer(tenant_id) and reserve_internal.has_capability(tenant_id,'customers.read_all'));

-- The append-only receipt is also the registration event. It contains no profile values.
create table reserve_internal.customer_registrations (
 tenant_id uuid not null, actor_user_id uuid not null references reserve.users(id),
 request_key uuid not null, actor_membership_id uuid not null references reserve.memberships(id),
 fingerprint text not null check(fingerprint ~ '^[0-9a-f]{64}$'), customer_id uuid not null,
 registered_at timestamptz not null default clock_timestamp(),
 primary key(tenant_id,actor_user_id,request_key), unique(tenant_id,customer_id),
 foreign key(tenant_id,customer_id) references reserve_internal.customer_profiles(tenant_id,customer_id)
);
alter table reserve_internal.customer_registrations enable row level security;
revoke all on reserve_internal.customer_registrations from public,anon,authenticated,service_role;
grant select(tenant_id,actor_user_id,request_key,customer_id,registered_at,fingerprint),
 insert(tenant_id,actor_user_id,actor_membership_id,request_key,customer_id,fingerprint)
 on reserve_internal.customer_registrations to reserve_customer_registrar;
create policy registration_receipt_read on reserve_internal.customer_registrations for select to reserve_customer_registrar
 using(actor_user_id=reserve_internal.schedule_actor() and reserve_internal.can_register_customer(tenant_id));
create policy registration_receipt_insert on reserve_internal.customer_registrations for insert to reserve_customer_registrar
 with check(actor_user_id=reserve_internal.schedule_actor() and actor_membership_id=reserve_internal.current_membership_id(tenant_id)
 and reserve_internal.can_register_customer(tenant_id));

create function reserve_internal.registration_profile(profile jsonb) returns jsonb
language plpgsql immutable security invoker set search_path='' as $$
declare first_name text; last_name text; mail text; phone text;
 -- Unicode space separators accepted by the existing booking form, plus BOM for edge trimming.
 spaces constant text:=U&' \00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF';
begin
 if jsonb_typeof(profile) is distinct from 'object' or octet_length(profile::text)>3072
 or not (profile ?& array['given_name','surname','email','telephone']) or profile-array['given_name','surname','email','telephone']<>'{}'::jsonb
 or jsonb_typeof(profile->'given_name')<>'string' or jsonb_typeof(profile->'surname')<>'string'
 or jsonb_typeof(profile->'email') not in ('null','string') or jsonb_typeof(profile->'telephone') not in ('null','string')
 or exists(select from jsonb_each_text(profile) f where f.value ~ '[[:cntrl:]]') then
   raise exception using errcode='PT400',message='invalid_profile'; end if;
 first_name:=normalize(btrim(regexp_replace(profile->>'given_name','['||spaces||']+',' ','g')),NFC);
 last_name:=normalize(btrim(regexp_replace(profile->>'surname','['||spaces||']+',' ','g')),NFC);
 mail:=nullif(lower(btrim(profile->>'email',spaces)),'');
 phone:=nullif(regexp_replace(btrim(profile->>'telephone',spaces),'[ ()-]','','g'),'');
 if length(first_name) not between 1 and 80 or length(last_name) not between 1 and 80 or length(mail)>254
 or translate(mail,spaces,'')<>mail or mail !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' or phone !~ '^[+][1-9][0-9]{6,14}$'
 or (nullif(btrim(profile->>'telephone',spaces),'') is not null and phone is null)
 then raise exception using errcode='PT400',message='invalid_profile'; end if;
 return jsonb_build_object('given_name',first_name,'surname',last_name,'email',mail,'telephone',phone);
end $$;

-- Domain-separated MAC. The registrar cannot read the underlying booking key or sign booking offers.
create function reserve_internal.registration_stamp(target uuid,request_key uuid,profile jsonb) returns text
language sql stable strict security definer set search_path='' as $$
 select encode(extensions.hmac(convert_to(jsonb_build_array('reserve.customer.registration.v1',target,
 reserve_internal.schedule_actor(),request_key,profile)::text,'UTF8'),secret,'sha256'),'hex') from reserve_internal.creation_offer_key
$$;
alter function reserve_internal.registration_stamp(uuid,uuid,jsonb) owner to reserve_booking_executor;

create function reserve_internal.review_registration(target uuid,request_key uuid,profile jsonb,after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare p jsonb; matches jsonb; can_read boolean;
begin
 if not reserve_internal.can_register_customer(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
 if request_key is null then raise exception using errcode='PT400',message='invalid_request'; end if;
 p:=reserve_internal.registration_profile(profile);
 can_read:=reserve_internal.has_capability(target,'customers.read_all');
 if can_read then
   select coalesce(jsonb_agg(to_jsonb(m) order by id),'[]') into matches from (
     select customer_id id,given_name||' '||surname label,right(telephone,4) phone_suffix,
       lower(given_name)=lower(p->>'given_name') and lower(surname)=lower(p->>'surname') name_match,
       coalesce(email=p->>'email',false) email_match, coalesce(telephone=p->>'telephone',false) phone_match
     from reserve_internal.customer_profiles where tenant_id=target and (after_id is null or customer_id>after_id)
       and ((lower(given_name)=lower(p->>'given_name') and lower(surname)=lower(p->>'surname'))
         or email=p->>'email' or telephone=p->>'telephone') order by customer_id limit 10
   ) m;
 end if;
 return jsonb_build_object('profile',p,'review',reserve_internal.registration_stamp(target,request_key,p),'matches',matches);
end $$;

create function reserve_internal.registration_receipt(target uuid,request_key uuid,review text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb; stamp text;
begin
 if not reserve_internal.can_register_customer(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
 if request_key is null or review is null or review !~ '^[0-9a-f]{64}$' then raise exception using errcode='PT400',message='invalid_request'; end if;
 select jsonb_build_object('customer_id',r.customer_id,'registered_at',r.registered_at,'request_key',r.request_key),r.fingerprint
 into result,stamp from reserve_internal.customer_registrations r where r.tenant_id=target and r.actor_user_id=reserve_internal.schedule_actor()
 and r.request_key=registration_receipt.request_key;
 if not found then return jsonb_build_object('recorded',false); end if;
 if stamp<>review then raise exception using errcode='PT409',message='registration_conflict'; end if;
 return result;
end $$;

create function reserve_internal.register_customer(target uuid,request_key uuid,profile jsonb,review text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare p jsonb; person uuid; result jsonb;
begin
 if not reserve_internal.can_register_customer(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
 p:=reserve_internal.registration_profile(profile);
 if review is distinct from reserve_internal.registration_stamp(target,request_key,p) then
   raise exception using errcode='PT409',message='registration_conflict'; end if;
 -- Serialise identical keys only. Different explicit decisions may register different people sharing contacts.
 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array(target,reserve_internal.schedule_actor(),request_key)::text,0));
 result:=reserve_internal.registration_receipt(target,request_key,review);
 if result ? 'customer_id' then return result; end if;
 person:=reserve_internal.new_unverified_customer(target,p->>'given_name',p->>'surname',p->>'email',p->>'telephone');
 insert into reserve_internal.customer_registrations(tenant_id,actor_user_id,request_key,actor_membership_id,fingerprint,customer_id)
 values(target,reserve_internal.schedule_actor(),request_key,reserve_internal.current_membership_id(target),review,person)
 returning jsonb_build_object('customer_id',customer_id,'registered_at',registered_at,'request_key',customer_registrations.request_key) into result;
 return result;
exception
 when unique_violation then raise serialization_failure using message='retry_registration';
 when serialization_failure or deadlock_detected or sqlstate 'PT400' or sqlstate 'PT403' or sqlstate 'PT409' then raise;
 when others then raise exception using errcode='PT503',message='registration_unconfirmed';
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
        'appointments.create','appointments.read_own','appointments.update_all','appointments.cancel_all','customers.create','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.manage_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;
revoke all on function reserve_internal.can_register_customer(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.can_register_customer(uuid) to reserve_customer_registrar;
revoke all on function reserve_internal.registration_profile(jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.registration_profile(jsonb) to reserve_customer_registrar;
revoke all on function reserve_internal.registration_stamp(uuid,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.registration_stamp(uuid,uuid,jsonb) to reserve_customer_registrar;
alter function reserve_internal.review_registration(uuid,uuid,jsonb,uuid) owner to reserve_customer_registrar;
create function public.reserve_review_registration(target uuid,request_key uuid,profile jsonb,after_id uuid) returns jsonb
language sql stable security invoker set search_path='' as $$ select reserve_internal.review_registration(target,request_key,profile,after_id) $$;
revoke all on function reserve_internal.review_registration(uuid,uuid,jsonb,uuid),public.reserve_review_registration(uuid,uuid,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.review_registration(uuid,uuid,jsonb,uuid),public.reserve_review_registration(uuid,uuid,jsonb,uuid) to authenticated;
alter function reserve_internal.registration_receipt(uuid,uuid,text) owner to reserve_customer_registrar;
create function public.reserve_registration_receipt(target uuid,request_key uuid,review text) returns jsonb
language sql stable security invoker set search_path='' as $$ select reserve_internal.registration_receipt(target,request_key,review) $$;
revoke all on function reserve_internal.registration_receipt(uuid,uuid,text),public.reserve_registration_receipt(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.registration_receipt(uuid,uuid,text),public.reserve_registration_receipt(uuid,uuid,text) to authenticated;
alter function reserve_internal.register_customer(uuid,uuid,jsonb,text) owner to reserve_customer_registrar;
create function public.reserve_register_customer(target uuid,request_key uuid,profile jsonb,review text) returns jsonb
language sql volatile security invoker set search_path='' as $$ select reserve_internal.register_customer(target,request_key,profile,review) $$;
revoke all on function reserve_internal.register_customer(uuid,uuid,jsonb,text),public.reserve_register_customer(uuid,uuid,jsonb,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.register_customer(uuid,uuid,jsonb,text),public.reserve_register_customer(uuid,uuid,jsonb,text) to authenticated;
revoke create on schema reserve_internal from reserve_customer_registrar,reserve_booking_executor;
revoke reserve_customer_registrar,reserve_booking_executor,reserve_workspace_reader from postgres;
notify pgrst,'reload schema';
commit;
