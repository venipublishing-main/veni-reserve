-- Website-owned candidate following the accepted 51-version ledger.
begin;
create role reserve_admission_manager nologin noinherit nobypassrls;
create role reserve_admission_reader nologin noinherit nobypassrls;
grant reserve_admission_manager,reserve_admission_reader,reserve_booking_executor,reserve_booking_fence_executor to postgres;
grant usage on schema reserve_internal to reserve_admission_manager,reserve_admission_reader;
grant usage on schema reserve to reserve_admission_manager;
grant create on schema reserve_internal to reserve_admission_manager,reserve_admission_reader,reserve_booking_executor;
grant execute on function reserve_internal.can_manage_capture(uuid),reserve_internal.schedule_actor(),
  reserve_internal.current_membership_id(uuid),reserve_internal.has_capability(uuid,text),
  reserve_internal.tenant_access_enabled(uuid) to reserve_admission_manager;
grant select(id,status) on reserve.tenants to reserve_admission_manager;
create policy admission_active_business on reserve.tenants for select to reserve_admission_manager
  using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));
grant select(tenant_id,id,name) on reserve_internal.services to reserve_admission_manager;
create policy admission_service_choices on reserve_internal.services for select to reserve_admission_manager
  using(reserve_internal.can_manage_capture(tenant_id));

-- Append-only decisions are also the projection source and operation receipts.
-- Every event carries the current default/suspension. A null service mode restores inheritance.
create table reserve_internal.booking_admission_changes (
  tenant_id uuid not null references reserve.tenants(id),
  revision integer not null check(revision>0),
  service_id uuid,
  default_mode text not null check(default_mode in ('INSTANT','APPROVAL_REQUIRED','STAFF_ONLY')),
  suspended boolean not null,
  service_mode text check(service_mode in ('INSTANT','APPROVAL_REQUIRED','STAFF_ONLY')),
  previous jsonb not null,
  actor_user_id uuid not null references reserve.users(id),
  membership_id uuid not null references reserve.memberships(id),
  request_key uuid not null,
  decided_at timestamptz not null default clock_timestamp(),
  primary key(tenant_id,revision), unique(tenant_id,actor_user_id,request_key),
  foreign key(tenant_id,service_id) references reserve_internal.services(tenant_id,id),
  check(service_id is not null or service_mode is null)
);
create index admission_latest_service on reserve_internal.booking_admission_changes(tenant_id,service_id,revision desc)
  where service_id is not null;
alter table reserve_internal.booking_admission_changes enable row level security;
revoke all on reserve_internal.booking_admission_changes from public,anon,authenticated,service_role;
create trigger immutable_admission before update or delete or truncate on reserve_internal.booking_admission_changes
  for each statement execute function reserve_internal.reject_mutation();
create trigger admission_fence after insert on reserve_internal.booking_admission_changes
  for each row execute function reserve_internal.advance_booking_fence();

grant select(tenant_id,revision,service_id,default_mode,suspended,service_mode)
  on reserve_internal.booking_admission_changes to reserve_admission_reader;
create policy admission_resolution on reserve_internal.booking_admission_changes for select to reserve_admission_reader using(true);
grant select(tenant_id,revision,service_id,default_mode,suspended,service_mode,previous,actor_user_id,membership_id,request_key,decided_at),
  insert(tenant_id,revision,service_id,default_mode,suspended,service_mode,previous,actor_user_id,membership_id,request_key)
  on reserve_internal.booking_admission_changes to reserve_admission_manager;
create policy admission_history on reserve_internal.booking_admission_changes for select to reserve_admission_manager
  using(reserve_internal.can_manage_capture(tenant_id));
create policy admission_change on reserve_internal.booking_admission_changes for insert to reserve_admission_manager
  with check(reserve_internal.can_manage_capture(tenant_id) and actor_user_id=reserve_internal.schedule_actor()
    and membership_id=reserve_internal.current_membership_id(tenant_id));

create function reserve_internal.booking_admission(target uuid,service uuid) returns jsonb
language sql stable security definer set search_path='' as $$
  with business as (select revision,default_mode,suspended from reserve_internal.booking_admission_changes
    where tenant_id=target order by revision desc limit 1),
  override as (select service_mode from reserve_internal.booking_admission_changes
    where tenant_id=target and service_id=service order by revision desc limit 1)
  select jsonb_build_object('revision',coalesce(b.revision,0),'default_mode',coalesce(b.default_mode,'STAFF_ONLY'),
    'suspended',coalesce(b.suspended,false),'service_mode',o.service_mode,'effective',
    case when b.suspended then 'SUSPENDED' else coalesce(o.service_mode,b.default_mode,'STAFF_ONLY') end)
  from (values(1)) seed(i) left join business b on true left join override o on true
$$;
alter function reserve_internal.booking_admission(uuid,uuid) owner to reserve_admission_reader;
revoke all on function reserve_internal.booking_admission(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.booking_admission(uuid,uuid) to reserve_admission_manager;

-- Historical principals have no fabricated admission version. New guest creation
-- must bind its transaction-scoped principal to the reviewed Service and revision.
alter table reserve_internal.public_booking_principals add column reviewed_service uuid,
  add column admission_revision integer,
  add foreign key(tenant_id,admission_revision) references reserve_internal.booking_admission_changes(tenant_id,revision);
grant select(tenant_id,id,reviewed_service,admission_revision,active_transaction)
  on reserve_internal.public_booking_principals to reserve_admission_reader;
create policy admission_active_principal on reserve_internal.public_booking_principals for select to reserve_admission_reader
  using(active_transaction=pg_current_xact_id());
create function reserve_internal.enforce_public_admission() returns trigger
language plpgsql security definer set search_path='' as $$
declare service uuid; expected integer; policy jsonb;
begin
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
alter function reserve_internal.enforce_public_admission() owner to reserve_admission_reader;
revoke all on function reserve_internal.enforce_public_admission() from public,anon,authenticated,service_role;
create trigger require_guest_admission before insert on reserve_internal.public_booking_principals
  for each row execute function reserve_internal.enforce_public_admission();
create trigger require_guest_admission before insert on reserve_internal.appointments
  for each row when(new.booking_source='PUBLIC_BOOKING') execute function reserve_internal.enforce_public_admission();

create function reserve_internal.admission_stamp(target uuid,expected integer,request_key uuid,proposal jsonb) returns text
language sql stable strict security definer set search_path='' as $$
  select reserve_internal.assisted_mac(jsonb_build_array('booking-admission-v1',target,reserve_internal.schedule_actor(),expected,request_key,proposal))
$$;
alter function reserve_internal.admission_stamp(uuid,integer,uuid,jsonb) owner to reserve_booking_executor;
revoke all on function reserve_internal.admission_stamp(uuid,integer,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.admission_stamp(uuid,integer,uuid,jsonb) to reserve_admission_manager;

create function reserve_internal.admission_configuration(target uuid,after_service uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare choices jsonb; history jsonb;
begin
  if not reserve_internal.can_manage_capture(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  select coalesce(jsonb_agg(to_jsonb(s) order by id),'[]') into choices from
    (select id,name,reserve_internal.booking_admission(target,id)->'service_mode' as override from reserve_internal.services
       where tenant_id=target and (after_service is null or id>after_service) order by id limit 21) s;
  select coalesce(jsonb_agg(to_jsonb(h) order by revision desc),'[]') into history from
    (select revision,service_id,previous,default_mode,suspended,service_mode,actor_user_id,membership_id,decided_at
       from reserve_internal.booking_admission_changes where tenant_id=target order by revision desc limit 20) h;
  return jsonb_build_object('business',reserve_internal.booking_admission(target,null),'services',choices-20,
    'more',jsonb_array_length(choices)>20,'history',history);
end $$;

create function reserve_internal.admission_decision(target uuid,expected integer,request_key uuid,proposal jsonb,action text,review text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); service uuid; state jsonb; before_value jsonb; d reserve_internal.booking_admission_changes;
  stamp text; desired text; pause boolean; applied jsonb;
begin
  if not reserve_internal.can_manage_capture(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if expected is null or expected<0 or expected>=2147483647 or request_key is null or jsonb_typeof(proposal) is distinct from 'object'
    or action is null or action not in ('review','commit','receipt') then raise exception using errcode='PT400',message='invalid_request'; end if;
  if proposal ? 'service' then
    if not proposal ? 'mode' or proposal-array['service','mode']<>'{}' or jsonb_typeof(proposal->'service')<>'string' or
      proposal->>'service' !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then raise exception using errcode='PT400',message='invalid_request'; end if;
    service:=(proposal->>'service')::uuid;
  elsif not (proposal ?& array['mode','suspended']) or proposal-array['mode','suspended']<>'{}' or
    jsonb_typeof(proposal->'suspended')<>'boolean' or jsonb_typeof(proposal->'mode')<>'string' then
    raise exception using errcode='PT400',message='invalid_request';
  end if;
  desired:=proposal->>'mode';
  if desired not in ('INSTANT','APPROVAL_REQUIRED','STAFF_ONLY') then raise exception using errcode='PT400',message='invalid_request'; end if;
  stamp:=reserve_internal.admission_stamp(target,expected,request_key,proposal);
  if (action='review' and review is not null) or (action<>'review' and review is distinct from stamp)
    then raise exception using errcode='PT409',message='request_conflict'; end if;
  select * into d from reserve_internal.booking_admission_changes e where e.tenant_id=target and e.actor_user_id=actor and e.request_key=admission_decision.request_key;
  if found then
    applied:=case when d.service_id is null then jsonb_build_object('mode',d.default_mode,'suspended',d.suspended)
      else jsonb_build_object('service',d.service_id,'mode',d.service_mode) end;
    if action='review' or expected<>d.revision-1 or proposal<>applied then raise exception using errcode='PT409',message='request_conflict'; end if;
  elsif action='receipt' then return jsonb_build_object('recorded',false);
  else
    if service is not null and not exists(select from reserve_internal.services where tenant_id=target and id=service)
      then raise exception using errcode='PT404',message='service_unavailable'; end if;
    state:=reserve_internal.booking_admission(target,service);
    if expected<>(state->>'revision')::int then raise exception using errcode='PT409',message='stale_revision'; end if;
    if service is not null and expected=0 then raise exception using errcode='PT409',message='set_default_first'; end if;
    before_value:=case when service is null then jsonb_build_object('mode',state->'default_mode','suspended',state->'suspended')
      else jsonb_build_object('service',service,'mode',state->'service_mode') end;
    if proposal=before_value and expected>0 then raise exception using errcode='PT409',message='unchanged_policy'; end if;
    if action='review' then return jsonb_build_object('previous',before_value,'proposed',proposal,'revision',expected,'review',stamp); end if;
    if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    pause:=case when service is null then (proposal->>'suspended')::boolean else (state->>'suspended')::boolean end;
    insert into reserve_internal.booking_admission_changes(tenant_id,revision,service_id,default_mode,suspended,service_mode,previous,actor_user_id,membership_id,request_key)
      values(target,expected+1,service,case when service is null then desired else state->>'default_mode' end,pause,
        case when service is not null then desired end,before_value,actor,reserve_internal.current_membership_id(target),request_key) returning * into d;
  end if;
  return jsonb_build_object('recorded',true,'request_key',d.request_key,'revision',d.revision,'previous',d.previous,'proposed',proposal,
    'actor',d.actor_user_id,'membership',d.membership_id,'at',d.decided_at);
exception when unique_violation then raise exception using errcode='40001',message='retry_transaction';
end $$;
alter function reserve_internal.admission_configuration(uuid,uuid) owner to reserve_admission_manager;
create function public.reserve_admission_configuration(target uuid,after_service uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.admission_configuration(target,after_service)
$$;
revoke all on function reserve_internal.admission_configuration(uuid,uuid),public.reserve_admission_configuration(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.admission_configuration(uuid,uuid),public.reserve_admission_configuration(uuid,uuid) to authenticated;
alter function reserve_internal.admission_decision(uuid,integer,uuid,jsonb,text,text) owner to reserve_admission_manager;
create function public.reserve_admission_decision(target uuid,expected integer,request_key uuid,proposal jsonb,action text,review text) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.admission_decision(target,expected,request_key,proposal,action,review)
$$;
revoke all on function reserve_internal.admission_decision(uuid,integer,uuid,jsonb,text,text),public.reserve_admission_decision(uuid,integer,uuid,jsonb,text,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.admission_decision(uuid,integer,uuid,jsonb,text,text),public.reserve_admission_decision(uuid,integer,uuid,jsonb,text,text) to authenticated;
revoke create on schema reserve_internal from reserve_admission_manager,reserve_admission_reader,reserve_booking_executor;
revoke reserve_admission_manager,reserve_admission_reader,reserve_booking_executor from postgres;
notify pgrst,'reload schema';
revoke reserve_booking_fence_executor from postgres;
commit;
