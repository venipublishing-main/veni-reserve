-- Disposable fixture installation only. Website owns any future canonical migration.
begin;
do $$begin
  if current_setting('reserve.local_catalogue_fixture',true) is distinct from 'reserve_m32_local' then
    raise exception 'Use the guarded loopback fixture installer';
  end if;
end$$;
create schema reserve_sample;
revoke all on schema reserve_sample from public,anon,authenticated,service_role;
create role reserve_sample_catalogue_reader nologin noinherit nobypassrls;
create role reserve_sample_catalogue_invalidator nologin noinherit nobypassrls;
grant reserve_sample_catalogue_reader,reserve_sample_catalogue_invalidator to postgres;
grant usage on schema reserve_sample to reserve_sample_catalogue_invalidator,reserve_sample_catalogue_reader,anon;
grant usage on schema reserve,reserve_internal to reserve_sample_catalogue_reader;

-- One reviewed publication per business. Removing a row withdraws the complete version.
create table reserve_sample.publication (
  tenant_id uuid primary key references reserve.tenants(id),
  slug text collate "C" unique not null check(length(slug) between 1 and 63 and slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
    and slug not in ('book','api','app','www','admin','auth','account','login','signup','development','preview',
      'playground','demo','health','ready','assets','static','support','help','booking','settings','register','logout','reserve')),
  version uuid unique not null,
  profile_revision integer not null check(profile_revision>0)
);
alter table reserve_sample.publication enable row level security;
revoke all on reserve_sample.publication from public,anon,authenticated,service_role;
grant select on reserve_sample.publication to reserve_sample_catalogue_reader;
create policy reader on reserve_sample.publication for select to reserve_sample_catalogue_reader using(true);

-- Local publication reader may evaluate the existing Account decision only for
-- a synthetic business that has an explicit publication row.
grant usage on schema veni_account_entitlements to reserve_sample_catalogue_reader;
grant select on veni_account_entitlements.reserve_publish_grants to reserve_sample_catalogue_reader;
create policy sample_published_decision on veni_account_entitlements.reserve_publish_grants
  for select to reserve_sample_catalogue_reader using (
    exists (select from reserve_sample.publication where tenant_id=business_id));
grant execute on function reserve_internal.account_publish_entitlement(uuid) to reserve_sample_catalogue_reader;

grant select(tenant_id),delete on reserve_sample.publication to reserve_sample_catalogue_invalidator;
create policy invalidate_read on reserve_sample.publication for select to reserve_sample_catalogue_invalidator using(pg_trigger_depth()>0);
create policy invalidate_write on reserve_sample.publication for delete to reserve_sample_catalogue_invalidator using(pg_trigger_depth()>0);
-- Evaluate the reader contract also for values the canonical adapter cannot emit.
create function reserve_sample.qualifies_for_publication(target uuid,business uuid,product text,capability text,
  basis text,valid_from timestamptz,expires_at timestamptz,revoked_at timestamptz,decision_time timestamptz)
returns boolean language sql immutable security invoker set search_path='' as $$
  select coalesce(business=target and product='reserve' and capability='publish' and basis in ('subscription','free_pilot')
    and revoked_at is null and isfinite(valid_from) and isfinite(expires_at)
    and valid_from<=decision_time and decision_time<expires_at,false)
$$;
revoke all on function reserve_sample.qualifies_for_publication(uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz) from public,anon,authenticated,service_role;
grant execute on function reserve_sample.qualifies_for_publication(uuid,uuid,text,text,text,timestamptz,timestamptz,timestamptz,timestamptz) to reserve_sample_catalogue_reader;

create function reserve_sample.invalidate_publication() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if tg_table_name='tenants' then
    delete from reserve_sample.publication where tenant_id=old.id;
  else
    if tg_op<>'INSERT' then delete from reserve_sample.publication where tenant_id=old.tenant_id; end if;
    if tg_op<>'DELETE' then delete from reserve_sample.publication where tenant_id=new.tenant_id; end if;
  end if;
  return null;
end$$;
grant create on schema reserve_sample to reserve_sample_catalogue_invalidator;
alter function reserve_sample.invalidate_publication() owner to reserve_sample_catalogue_invalidator;
revoke create on schema reserve_sample from reserve_sample_catalogue_invalidator;
revoke all on function reserve_sample.invalidate_publication() from public,anon,authenticated,service_role;
create trigger invalidate_sample after update of status on reserve.tenants for each row execute function reserve_sample.invalidate_publication();
do $$declare subject text;
begin
  foreach subject in array array['tenant_business_settings','services','locations','staff_members','eligibility_links'] loop
    execute format('create trigger invalidate_sample after insert or update or delete on reserve_internal.%I for each row execute function reserve_sample.invalidate_publication()',subject);
    execute format('create policy sample_catalogue_read on reserve_internal.%I for select to reserve_sample_catalogue_reader
      using (exists(select from reserve_sample.publication pub where pub.tenant_id=%I.tenant_id))',subject,subject);
  end loop;
end$$;
create policy sample_catalogue_read on reserve.tenants for select to reserve_sample_catalogue_reader
  using(status='ACTIVE' and exists(select from reserve_sample.publication pub where pub.tenant_id=id));
grant select(id,status) on reserve.tenants to reserve_sample_catalogue_reader;
grant select(tenant_id,revision,display_name,timezone,default_locale,default_currency,staff_member_singular,staff_member_plural)
  on reserve_internal.tenant_business_settings to reserve_sample_catalogue_reader;
grant select(tenant_id,id,name,description,category,duration_minutes,price_display,price_minor_units,currency_override,status,public_visible,online_bookable,sort_order)
  on reserve_internal.services to reserve_sample_catalogue_reader;
grant select(tenant_id,id,name,description,kind,timezone_override,status,public_visible,sort_order)
  on reserve_internal.locations to reserve_sample_catalogue_reader;
grant select(tenant_id,id,public_display_name,biography,status,public_visible,online_bookable,no_preference_eligible,sort_order)
  on reserve_internal.staff_members to reserve_sample_catalogue_reader;
grant select(tenant_id,kind,staff_id,service_id,location_id,enabled,online_bookable_override,duration_override_minutes,price_override_minor_units)
  on reserve_internal.eligibility_links to reserve_sample_catalogue_reader;

-- Shared structural roster. Only the two private projections can consume hidden identities.
create function reserve_sample.roster(business uuid,offering uuid,venue uuid)
returns table(id uuid,sort_order integer,public_visible boolean,public_display_name text,biography text,no_preference_eligible boolean)
language sql stable security invoker set search_path='' as $$
  select p.id,p.sort_order,p.public_visible,p.public_display_name,p.biography,p.no_preference_eligible
from reserve_internal.staff_members p join reserve_internal.eligibility_links ss on ss.tenant_id=p.tenant_id and ss.staff_id=p.id
        join reserve_internal.eligibility_links sl on sl.tenant_id=p.tenant_id and sl.staff_id=p.id
        where p.tenant_id=business and p.status='ACTIVE' and p.online_bookable and (p.public_visible or p.no_preference_eligible)
        and ss.kind='STAFF_SERVICE' and ss.enabled and ss.service_id=offering and ss.online_bookable_override is not false
        and sl.kind='STAFF_LOCATION' and sl.enabled and sl.location_id=venue
$$;
revoke all on function reserve_sample.roster(uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_sample.roster(uuid,uuid,uuid) to reserve_sample_catalogue_reader;

create function reserve_sample.catalogue(slug text, version uuid, service uuid, location uuid, staff uuid, automatic boolean)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare
  pub reserve_sample.publication;
  profile record;
  services jsonb; locations jsonb; people jsonb; allow_any boolean;
  site uuid:=location;
  decision_time timestamptz;
  entitlement_until timestamptz;
begin
  if automatic is null or (staff is not null and automatic) or ((staff is not null or automatic) and location is null)
    or (location is not null and service is null) or (service is not null and version is null) then return null; end if;
  select p.* into pub from reserve_sample.publication p join reserve.tenants t on t.id=p.tenant_id
    where p.slug=catalogue.slug and t.status='ACTIVE' and (catalogue.version is null or p.version=catalogue.version);
  if not found then return null; end if;
  select b.display_name,b.timezone,b.default_locale,b.default_currency,b.staff_member_singular,b.staff_member_plural into profile
    from reserve_internal.tenant_business_settings b where b.tenant_id=pub.tenant_id and b.revision=pub.profile_revision;
  if not found then return null; end if;

  decision_time:=clock_timestamp();
  select max(e.expires_at) into entitlement_until from reserve_internal.account_publish_entitlement(pub.tenant_id) e where reserve_sample.qualifies_for_publication(pub.tenant_id,e.business_id,e.product,e.capability,
       e.basis,e.valid_from,e.expires_at,e.revoked_at,decision_time);
  if entitlement_until is null then return null; end if;

  -- Tenant-leading indexes bound this local catalogue envelope. An oversized publication is unavailable in full.
  if exists(select from reserve_internal.services where tenant_id=pub.tenant_id offset 64 limit 1)
    or exists(select from reserve_internal.locations where tenant_id=pub.tenant_id offset 64 limit 1)
    or exists(select from reserve_internal.staff_members where tenant_id=pub.tenant_id offset 64 limit 1)
    or exists(select from reserve_internal.eligibility_links where tenant_id=pub.tenant_id offset 512 limit 1) then return null; end if;
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',s.id,'name',s.name,'description',s.description,'category',s.category,
    'minutes',case when not v.duration_varies then s.duration_minutes end,
    'price',case when s.price_display='HIDDEN' then null
      when s.price_display='ON_REQUEST' or v.price_varies then jsonb_build_object('display','ON_REQUEST')
      else jsonb_build_object('display',s.price_display,'minor',s.price_minor_units,'currency',coalesce(s.currency_override,profile.default_currency)) end))
    order by s.sort_order,s.id),'[]'::jsonb) into services
    from reserve_internal.services s cross join lateral (
      select exists(select from reserve_internal.eligibility_links x where x.tenant_id=s.tenant_id and x.service_id=s.id
        and x.kind='STAFF_SERVICE' and x.enabled and x.online_bookable_override is not false
        and x.duration_override_minutes is not null and x.duration_override_minutes<>s.duration_minutes) duration_varies,
        exists(select from reserve_internal.eligibility_links x where x.tenant_id=s.tenant_id and x.service_id=s.id
        and x.kind='STAFF_SERVICE' and x.enabled and x.online_bookable_override is not false
        and x.price_override_minor_units is not null and x.price_override_minor_units is distinct from s.price_minor_units) price_varies
    ) v where s.tenant_id=pub.tenant_id and s.status='ACTIVE' and s.public_visible and s.online_bookable;

  if service is not null then
    if not services @> jsonb_build_array(jsonb_build_object('id',service)) then return null; end if;
    select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',l.id,'name',l.name,'kind',l.kind,'description',l.description,
      'timezone',coalesce(l.timezone_override,profile.timezone))) order by l.sort_order,l.id),'[]'::jsonb) into locations
      from reserve_internal.locations l join reserve_internal.eligibility_links sl on sl.tenant_id=l.tenant_id and sl.location_id=l.id
      where l.tenant_id=pub.tenant_id and l.status='ACTIVE' and l.public_visible and sl.kind='SERVICE_LOCATION' and sl.enabled and sl.service_id=service;
    if site is null and jsonb_array_length(locations)=1 then site:=(locations->0->>'id')::uuid; end if;
    if site is not null then
      if not locations @> jsonb_build_array(jsonb_build_object('id',site)) then return null; end if;
      select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object('id',p.id,'name',p.public_display_name,'bio',p.biography))
          order by p.sort_order,p.id) filter(where p.public_visible and p.public_display_name is not null),'[]'::jsonb),coalesce(bool_or(p.no_preference_eligible),false) into people,allow_any
        from reserve_sample.roster(pub.tenant_id,service,site) p;
      if (automatic and not allow_any) or (staff is not null and not people @> jsonb_build_array(jsonb_build_object('id',staff))) then return null; end if;
    end if;
  end if;
  if clock_timestamp()>=entitlement_until then return null; end if;
  return jsonb_strip_nulls(jsonb_build_object('version',pub.version,'business',jsonb_build_object('name',profile.display_name,
    'locale',profile.default_locale,'timezone',profile.timezone,'staffSingular',profile.staff_member_singular,'staffPlural',profile.staff_member_plural),
    'services',services,'locations',locations,'staff',people,'noPreference',allow_any,'selection',
    jsonb_build_object('service',service,'location',site,'staff',staff,'mode',case when automatic then 'NO_PREFERENCE' when staff is not null then 'NAMED' end)));
exception when query_canceled or others then return null;
end$$;
grant create on schema reserve_sample to reserve_sample_catalogue_reader;
alter function reserve_sample.catalogue(text,uuid,uuid,uuid,uuid,boolean) owner to reserve_sample_catalogue_reader;
revoke create on schema reserve_sample from reserve_sample_catalogue_reader;
create function public.reserve_sample_catalogue(slug text,version uuid,service uuid,location uuid,staff uuid,automatic boolean) returns jsonb
language sql stable security invoker set search_path='' as $$select reserve_sample.catalogue($1,$2,$3,$4,$5,$6)$$;
revoke all on function reserve_sample.catalogue(text,uuid,uuid,uuid,uuid,boolean),public.reserve_sample_catalogue(text,uuid,uuid,uuid,uuid,boolean)
  from public,anon,authenticated,service_role;
grant execute on function reserve_sample.catalogue(text,uuid,uuid,uuid,uuid,boolean),public.reserve_sample_catalogue(text,uuid,uuid,uuid,uuid,boolean) to anon;
revoke reserve_sample_catalogue_reader,reserve_sample_catalogue_invalidator from postgres;
notify pgrst,'reload schema';
commit;
