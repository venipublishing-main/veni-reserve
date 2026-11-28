-- Website-owned forward candidate following the 48-version shared ledger.
begin;
create role reserve_contact_editor nologin noinherit nobypassrls;
grant reserve_contact_editor,reserve_booking_executor,reserve_workspace_reader to postgres;
grant usage on schema reserve,reserve_internal to reserve_contact_editor;
grant create on schema reserve_internal to reserve_contact_editor,reserve_booking_executor;
alter table reserve_internal.customer_profiles add column revision integer not null default 1 check(revision>0);

grant execute on function reserve_internal.schedule_actor(),reserve_internal.current_membership_id(uuid),
 reserve_internal.tenant_access_enabled(uuid),reserve_internal.has_capability(uuid,text),
 reserve_internal.registration_profile(jsonb) to reserve_contact_editor;
grant select(id,status) on reserve.tenants to reserve_contact_editor;
create policy contact_business on reserve.tenants for select to reserve_contact_editor
 using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));

create function reserve_internal.contact_access(target uuid,editing boolean) returns boolean
language sql stable security invoker set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and exists(select from reserve.tenants where id=target and status='ACTIVE')
 and reserve_internal.current_membership_id(target) is not null and reserve_internal.has_capability(target,'tenant.read')
 and reserve_internal.has_capability(target,'customers.read_all') and (not editing or reserve_internal.has_capability(target,'customers.update'))
$$;
grant select(tenant_id,customer_id,given_name,surname,email,telephone,revision),update(email,telephone,revision)
 on reserve_internal.customer_profiles to reserve_contact_editor;
create policy contact_profile_read on reserve_internal.customer_profiles for select to reserve_contact_editor using(reserve_internal.contact_access(tenant_id,false));
create policy contact_profile_update on reserve_internal.customer_profiles for update to reserve_contact_editor using(reserve_internal.contact_access(tenant_id,true))
 with check(reserve_internal.contact_access(tenant_id,true));

create table reserve_internal.customer_contact_changes (
 tenant_id uuid not null, customer_id uuid not null, actor_user_id uuid not null references reserve.users(id),
 actor_membership_id uuid not null references reserve.memberships(id), request_key uuid not null,
 revision integer not null check(revision>1), changed_at timestamptz not null default clock_timestamp(),
 email_changed boolean not null, telephone_changed boolean not null, check(email_changed or telephone_changed),
 fingerprint text not null check(fingerprint ~ '^[0-9a-f]{64}$'),
 primary key(tenant_id,actor_user_id,request_key), unique(tenant_id,customer_id,revision),
 foreign key(tenant_id,customer_id) references reserve_internal.customer_profiles(tenant_id,customer_id)
);
alter table reserve_internal.customer_contact_changes enable row level security;
revoke all on reserve_internal.customer_contact_changes from public,anon,authenticated,service_role;
grant select(tenant_id,customer_id,actor_user_id,request_key,revision,changed_at,email_changed,telephone_changed,fingerprint),
 insert(tenant_id,customer_id,actor_user_id,actor_membership_id,request_key,revision,email_changed,telephone_changed,fingerprint)
 on reserve_internal.customer_contact_changes to reserve_contact_editor;
create policy contact_event_read on reserve_internal.customer_contact_changes for select to reserve_contact_editor
 using(actor_user_id=reserve_internal.schedule_actor() and reserve_internal.contact_access(tenant_id,true));
create policy contact_event_insert on reserve_internal.customer_contact_changes for insert to reserve_contact_editor
 with check(actor_user_id=reserve_internal.schedule_actor() and actor_membership_id=reserve_internal.current_membership_id(tenant_id)
 and reserve_internal.contact_access(tenant_id,true));

create function reserve_internal.contact_values(contacts jsonb) returns jsonb
language plpgsql immutable security invoker set search_path='' as $$
declare normalized jsonb;
begin
 if jsonb_typeof(contacts) is distinct from 'object' or not(contacts ?& array['email','telephone'])
 or contacts-array['email','telephone']<>'{}'::jsonb then raise exception using errcode='PT400',message='invalid_contacts'; end if;
 -- Names are not part of the contact command. Use the canonical M6.16 validator.
 normalized:=reserve_internal.registration_profile(contacts||'{"given_name":"_","surname":"_"}')-array['given_name','surname'];
 if (contacts->>'email' is not null and normalized->>'email' is null)
 or (contacts->>'telephone' is not null and normalized->>'telephone' is null) then
   raise exception using errcode='PT400',message='invalid_contacts'; end if;
 return normalized;
exception when sqlstate 'PT400' then raise exception using errcode='PT400',message='invalid_contacts';
end $$;

create function reserve_internal.contact_stamp(target uuid,customer uuid,expected integer,request_key uuid,contacts jsonb) returns text
language sql stable strict security definer set search_path='' as $$
 select encode(extensions.hmac(convert_to(jsonb_build_array('reserve.customer.contacts.v1',target,reserve_internal.schedule_actor(),
 customer,expected,request_key,contacts)::text,'UTF8'),secret,'sha256'),'hex') from reserve_internal.creation_offer_key
$$;
alter function reserve_internal.contact_stamp(uuid,uuid,integer,uuid,jsonb) owner to reserve_booking_executor;

create function reserve_internal.search_customer_profiles(target uuid,search text,after_id uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare needle text:=lower(btrim(search)); phone text:=regexp_replace(needle,'[ ()-]','','g');
begin
 if not reserve_internal.contact_access(target,false) then raise exception using errcode='PT403',message='unauthorized'; end if;
 if needle is null or length(needle) not between 2 and 254 or length(search)>254 then raise exception using errcode='PT400',message='invalid_search'; end if;
 return (select coalesce(jsonb_agg(to_jsonb(m) order by id),'[]') from (
 select p.customer_id id,p.given_name||' '||p.surname label,right(p.telephone,4) phone_suffix
 from reserve_internal.customer_profiles p where p.tenant_id=target and (after_id is null or p.customer_id>after_id)
 and (needle in (lower(p.given_name||' '||p.surname),lower(p.email),p.customer_id::text) or p.telephone=phone)
 order by p.customer_id limit 10) m);
end $$;

create function reserve_internal.customer_profile(target uuid,customer uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not reserve_internal.contact_access(target,false) then raise exception using errcode='PT403',message='unauthorized'; end if;
 select jsonb_build_object('customer',customer_id,'revision',revision,'given_name',given_name,'surname',surname,'email',email,'telephone',telephone)
 into result from reserve_internal.customer_profiles where tenant_id=target and customer_id=customer;
 if not found then raise exception using errcode='PT404',message='profile_unavailable'; end if;
 return result;
end $$;

create function reserve_internal.review_contacts(target uuid,customer uuid,expected integer,request_key uuid,contacts jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare present jsonb; proposed jsonb;
begin
 if not reserve_internal.contact_access(target,true) then raise exception using errcode='PT403',message='unauthorized'; end if;
 if request_key is null or expected is null or expected<1 then raise exception using errcode='PT400',message='invalid_request'; end if;
 present:=reserve_internal.customer_profile(target,customer);
 if (present->>'revision')::integer<>expected then raise exception using errcode='PT409',message='stale_revision'; end if;
 proposed:=reserve_internal.contact_values(contacts);
 if present @> proposed then raise exception using errcode='PT409',message='unchanged_contacts'; end if;
 return jsonb_build_object('current',present,'proposed',proposed,'review',reserve_internal.contact_stamp(target,customer,expected,request_key,proposed));
end $$;

create function reserve_internal.contact_receipt(target uuid,customer uuid,expected integer,request_key uuid,review text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb; stamp text; found_customer uuid; version integer;
begin
 if not reserve_internal.contact_access(target,true) then raise exception using errcode='PT403',message='unauthorized'; end if;
 if request_key is null or customer is null or expected is null or expected<1 or review is null or review !~ '^[0-9a-f]{64}$' then
 raise exception using errcode='PT400',message='invalid_request'; end if;
 select jsonb_build_object('customer',r.customer_id,'request_key',r.request_key,'revision',r.revision,'changed_at',r.changed_at,
 'email_changed',r.email_changed,'telephone_changed',r.telephone_changed),r.fingerprint,r.customer_id,r.revision
 into result,stamp,found_customer,version from reserve_internal.customer_contact_changes r where r.tenant_id=target
 and r.actor_user_id=reserve_internal.schedule_actor() and r.request_key=contact_receipt.request_key;
 if found then
   if found_customer<>customer or version-1<>expected or stamp<>review then raise exception using errcode='PT409',message='request_conflict'; end if;
   return result;
 end if;
 select revision into version from reserve_internal.customer_profiles where tenant_id=target and customer_id=customer;
 if not found then raise exception using errcode='PT404',message='profile_unavailable'; end if;
 return jsonb_build_object('recorded',false,'obsolete',version<>expected);
end $$;

create function reserve_internal.correct_contacts(target uuid,customer uuid,expected integer,request_key uuid,contacts jsonb,review text) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare proposed jsonb; result jsonb; prior_email text; prior_telephone text; version integer;
begin
 if not reserve_internal.contact_access(target,true) then raise exception using errcode='PT403',message='unauthorized'; end if;
 proposed:=reserve_internal.contact_values(contacts);
 if review is distinct from reserve_internal.contact_stamp(target,customer,expected,request_key,proposed) then
 raise exception using errcode='PT409',message='request_conflict'; end if;
 perform pg_advisory_xact_lock(hashtextextended(jsonb_build_array('contacts',target,reserve_internal.schedule_actor(),request_key)::text,0));
 result:=reserve_internal.contact_receipt(target,customer,expected,request_key,review);
 if result ? 'revision' then return result; end if;
 select p.revision,p.email,p.telephone into version,prior_email,prior_telephone from reserve_internal.customer_profiles p
 where p.tenant_id=target and p.customer_id=customer for update;
 if not found then raise exception using errcode='PT404',message='profile_unavailable'; end if;
 if version<>expected then raise exception using errcode='PT409',message='stale_revision'; end if;
 if prior_email is not distinct from (proposed->>'email') and prior_telephone is not distinct from (proposed->>'telephone') then
 raise exception using errcode='PT409',message='unchanged_contacts'; end if;
 update reserve_internal.customer_profiles set email=proposed->>'email',telephone=proposed->>'telephone',revision=version+1
 where tenant_id=target and customer_id=customer and revision=expected;
 if not found then raise exception using errcode='PT409',message='stale_revision'; end if;
 insert into reserve_internal.customer_contact_changes(tenant_id,customer_id,actor_user_id,actor_membership_id,request_key,revision,
 email_changed,telephone_changed,fingerprint) values(target,customer,reserve_internal.schedule_actor(),reserve_internal.current_membership_id(target),
 request_key,version+1,prior_email is distinct from (proposed->>'email'),prior_telephone is distinct from (proposed->>'telephone'),review);
 return reserve_internal.contact_receipt(target,customer,expected,request_key,review);
exception
 when serialization_failure or deadlock_detected or sqlstate 'PT400' or sqlstate 'PT403' or sqlstate 'PT404' or sqlstate 'PT409' then raise;
 when query_canceled then raise exception using errcode='PT503',message='database_cancelled';
 when others then raise exception using errcode='PT503',message='correction_unconfirmed';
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
revoke all on function reserve_internal.contact_access(uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.contact_access(uuid,boolean) to reserve_contact_editor;
revoke all on function reserve_internal.contact_values(jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.contact_values(jsonb) to reserve_contact_editor;
revoke all on function reserve_internal.contact_stamp(uuid,uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.contact_stamp(uuid,uuid,integer,uuid,jsonb) to reserve_contact_editor;
alter function reserve_internal.search_customer_profiles(uuid,text,uuid) owner to reserve_contact_editor;
create function public.reserve_search_customer_profiles(target uuid,search text,after_id uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.search_customer_profiles(target,search,after_id)
$$;
revoke all on function reserve_internal.search_customer_profiles(uuid,text,uuid),public.reserve_search_customer_profiles(uuid,text,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.search_customer_profiles(uuid,text,uuid),public.reserve_search_customer_profiles(uuid,text,uuid) to authenticated;
alter function reserve_internal.customer_profile(uuid,uuid) owner to reserve_contact_editor;
create function public.reserve_customer_profile(target uuid,customer uuid) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.customer_profile(target,customer)
$$;
revoke all on function reserve_internal.customer_profile(uuid,uuid),public.reserve_customer_profile(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.customer_profile(uuid,uuid),public.reserve_customer_profile(uuid,uuid) to authenticated;
alter function reserve_internal.review_contacts(uuid,uuid,integer,uuid,jsonb) owner to reserve_contact_editor;
create function public.reserve_review_contacts(target uuid,customer uuid,expected integer,request_key uuid,contacts jsonb) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.review_contacts(target,customer,expected,request_key,contacts)
$$;
revoke all on function reserve_internal.review_contacts(uuid,uuid,integer,uuid,jsonb),public.reserve_review_contacts(uuid,uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.review_contacts(uuid,uuid,integer,uuid,jsonb),public.reserve_review_contacts(uuid,uuid,integer,uuid,jsonb) to authenticated;
alter function reserve_internal.contact_receipt(uuid,uuid,integer,uuid,text) owner to reserve_contact_editor;
create function public.reserve_contact_receipt(target uuid,customer uuid,expected integer,request_key uuid,review text) returns jsonb language sql stable security invoker set search_path='' as $$
 select reserve_internal.contact_receipt(target,customer,expected,request_key,review)
$$;
revoke all on function reserve_internal.contact_receipt(uuid,uuid,integer,uuid,text),public.reserve_contact_receipt(uuid,uuid,integer,uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.contact_receipt(uuid,uuid,integer,uuid,text),public.reserve_contact_receipt(uuid,uuid,integer,uuid,text) to authenticated;
alter function reserve_internal.correct_contacts(uuid,uuid,integer,uuid,jsonb,text) owner to reserve_contact_editor;
create function public.reserve_correct_contacts(target uuid,customer uuid,expected integer,request_key uuid,contacts jsonb,review text) returns jsonb language sql volatile security invoker set search_path='' as $$
 select reserve_internal.correct_contacts(target,customer,expected,request_key,contacts,review)
$$;
revoke all on function reserve_internal.correct_contacts(uuid,uuid,integer,uuid,jsonb,text),public.reserve_correct_contacts(uuid,uuid,integer,uuid,jsonb,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.correct_contacts(uuid,uuid,integer,uuid,jsonb,text),public.reserve_correct_contacts(uuid,uuid,integer,uuid,jsonb,text) to authenticated;
revoke create on schema reserve_internal from reserve_contact_editor,reserve_booking_executor;
revoke reserve_contact_editor,reserve_booking_executor,reserve_workspace_reader from postgres;
notify pgrst,'reload schema';
commit;
