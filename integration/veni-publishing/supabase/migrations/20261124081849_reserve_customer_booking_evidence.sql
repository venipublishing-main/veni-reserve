-- Website adoption candidate. Private, additive, with no customer-facing writer.
begin;
create table reserve_internal.customer_profiles (
  tenant_id uuid not null, customer_id uuid not null,
  given_name text not null check(length(btrim(given_name)) between 1 and 80),
  surname text not null check(length(btrim(surname)) between 1 and 80),
  email text check(length(email)<=254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'),
  telephone text check(telephone ~ '^[+][1-9][0-9]{6,14}$'),
  primary key(tenant_id,customer_id),
  foreign key(tenant_id,customer_id) references reserve_internal.customers(tenant_id,id)
);

-- Only a future trusted transaction can call this helper. It never searches for matches.
create function reserve_internal.new_unverified_customer(business uuid, given_name text, surname text, email text, telephone text)
returns uuid language plpgsql security invoker set search_path='' as $$
declare person uuid;
begin
  insert into reserve_internal.customers(tenant_id) values(business) returning id into person;
  insert into reserve_internal.customer_profiles values(business,person,btrim(given_name),btrim(surname),
    nullif(lower(btrim(email)),''),nullif(regexp_replace(telephone,'[ ()-]','','g'),''));
  return person;
end$$;
revoke all on function reserve_internal.new_unverified_customer(uuid,text,text,text,text) from public,anon,authenticated,service_role;

alter table reserve_internal.booking_participants add unique(tenant_id,appointment_id,customer_id);
create table reserve_internal.booking_people_context (
  tenant_id uuid not null, appointment_id uuid not null,
  primary_customer_id uuid not null, booker_customer_id uuid not null,
  relationship_claim text check(relationship_claim in ('parent','guardian','carer','assistant','other')),
  destination_kind text not null check(destination_kind in ('email','telephone')),
  destination text not null check(length(destination) between 1 and 254),
  booker_name text not null check(length(booker_name) between 1 and 161),
  participant_name text not null check(length(participant_name) between 1 and 161),
  primary key(tenant_id,appointment_id),
  foreign key(tenant_id,appointment_id,primary_customer_id) references reserve_internal.booking_participants(tenant_id,appointment_id,customer_id),
  foreign key(tenant_id,booker_customer_id) references reserve_internal.customers(tenant_id,id),
  check((primary_customer_id=booker_customer_id) = (relationship_claim is null))
);
create table reserve_internal.booking_form_settings (
  tenant_id uuid primary key references reserve.tenants(id),
  allow_on_behalf boolean not null default false,
  destination_kind text not null check(destination_kind in ('email','telephone'))
);
create table reserve_internal.booking_form_items (
  tenant_id uuid not null references reserve.tenants(id), id uuid not null default gen_random_uuid(),
  family text not null check(family in ('question','policy')),
  published_revision integer, archived boolean not null default false,
  customer_visible boolean not null default false,
  primary key(tenant_id,id), unique(tenant_id,id,family)
);
create table reserve_internal.booking_form_revisions (
  tenant_id uuid not null,item_id uuid not null,family text not null,
  revision integer not null check(revision>0),
  service_id uuid,location_id uuid,
  kind text not null, wording text not null check(length(btrim(wording)) between 1 and 1200),
  required boolean not null,
  rules jsonb not null default '{}' check(jsonb_typeof(rules)='object' and octet_length(rules::text)<=4096),
  primary key(tenant_id,item_id,revision,family),
  foreign key(tenant_id,item_id,family) references reserve_internal.booking_form_items(tenant_id,id,family),
  foreign key(tenant_id,service_id) references reserve_internal.services(tenant_id,id),
  foreign key(tenant_id,location_id) references reserve_internal.locations(tenant_id,id),
  check((family='question' and kind in ('short_text','long_text','single_choice','multiple_choice','yes_no','number','date','acknowledgement'))
    or (family='policy' and kind in ('booking_terms','cancellation','privacy_notice','service_acknowledgement','required_consent','marketing') and rules='{}')),
  check(kind<>'marketing' or not required)
);
alter table reserve_internal.booking_form_items add foreign key(tenant_id,id,published_revision,family)
  references reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family);

-- Exact content, purpose, option IDs and wording remain reachable via immutable revision.
-- Appointment-scoped people context preserves the responding booker, recipient and destination.
create table reserve_internal.booking_answers (
  tenant_id uuid not null,appointment_id uuid not null,item_id uuid not null,revision integer not null,
  family text generated always as ('question'::text) stored,
  answer jsonb not null check(answer <> 'null'::jsonb and octet_length(answer::text)<=4096),
  captured_at timestamptz not null default transaction_timestamp(), channel text not null check(channel='customer_booking'),
  primary key(tenant_id,appointment_id,item_id),
  foreign key(tenant_id,appointment_id) references reserve_internal.booking_people_context(tenant_id,appointment_id),
  foreign key(tenant_id,item_id,revision,family) references reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family)
);
create table reserve_internal.booking_consent_evidence (
  tenant_id uuid not null,appointment_id uuid not null,item_id uuid not null,revision integer not null,
  family text generated always as ('policy'::text) stored,
  choice boolean not null, captured_at timestamptz not null default transaction_timestamp(),
  channel text not null check(channel='customer_booking'),
  primary key(tenant_id,appointment_id,item_id),
  foreign key(tenant_id,appointment_id) references reserve_internal.booking_people_context(tenant_id,appointment_id),
  foreign key(tenant_id,item_id,revision,family) references reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family)
);
do $$declare rel text;
begin
  foreach rel in array array['booking_people_context','booking_form_revisions','booking_answers','booking_consent_evidence'] loop
    execute format('create trigger immutable before update or delete or truncate on reserve_internal.%I for each statement execute function reserve_internal.reject_mutation()',rel);
  end loop;
  foreach rel in array array['customer_profiles','booking_form_settings','booking_form_items','booking_form_revisions','booking_people_context','booking_answers','booking_consent_evidence'] loop
    execute format('alter table reserve_internal.%I enable row level security',rel);
    execute format('revoke all on reserve_internal.%I from public, anon, authenticated, service_role',rel);
  end loop;
end$$;
commit;
