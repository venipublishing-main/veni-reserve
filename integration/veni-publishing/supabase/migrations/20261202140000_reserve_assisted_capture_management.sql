-- Website-owned candidate following the 50-version integrated ledger.
begin;
create role reserve_capture_manager nologin noinherit nobypassrls;
grant reserve_capture_manager,reserve_booking_executor to postgres;
grant usage on schema reserve,reserve_internal to reserve_capture_manager;
grant create on schema reserve_internal to reserve_capture_manager,reserve_booking_executor;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.tenant_access_enabled(uuid),
  reserve_internal.current_membership_id(uuid),reserve_internal.has_capability(uuid,text) to reserve_capture_manager;
grant select(id,status) on reserve.tenants to reserve_capture_manager;
create policy capture_active_tenant on reserve.tenants for select to reserve_capture_manager
  using(status='ACTIVE' and reserve_internal.tenant_access_enabled(id));

create function reserve_internal.can_manage_capture(target uuid) returns boolean
language sql stable security invoker set search_path='' as $$
  select reserve_internal.schedule_actor() is not null
    and exists(select from reserve.tenants where id=target and status='ACTIVE')
    and reserve_internal.current_membership_id(target) is not null
    and reserve_internal.has_capability(target,'tenant.read')
    and reserve_internal.has_capability(target,'tenant.settings_manage')
$$;

-- A single immutable row is the revision, exact change evidence and operation receipt.
-- Absence of events is revision zero. Imported approvals have no invented event.
create table reserve_internal.capture_policy_changes (
  tenant_id uuid not null references reserve.tenants(id),
  revision integer not null check(revision>0),
  actor_user_id uuid not null references reserve.users(id),
  membership_id uuid not null references reserve.memberships(id),
  request_key uuid not null,
  previous_routes text[] not null,
  resulting_routes text[] not null,
  decided_at timestamptz not null default clock_timestamp(),
  primary key(tenant_id,revision), unique(tenant_id,actor_user_id,request_key),
  check(previous_routes<>resulting_routes and cardinality(previous_routes)<=10 and cardinality(resulting_routes)<=10)
);
alter table reserve_internal.capture_policy_changes enable row level security;
revoke all on reserve_internal.capture_policy_changes from public,anon,authenticated,service_role;
create trigger immutable_capture_change before update or delete on reserve_internal.capture_policy_changes
  for each row execute function reserve_internal.reject_mutation();
create trigger preserve_capture_history before truncate on reserve_internal.capture_policy_changes
  for each statement execute function reserve_internal.reject_mutation();
grant select(tenant_id,revision,actor_user_id,membership_id,request_key,previous_routes,resulting_routes,decided_at),
  insert(tenant_id,revision,actor_user_id,membership_id,request_key,previous_routes,resulting_routes)
  on reserve_internal.capture_policy_changes to reserve_capture_manager;
create policy capture_change_read on reserve_internal.capture_policy_changes for select to reserve_capture_manager
  using(reserve_internal.can_manage_capture(tenant_id));
create policy capture_change_write on reserve_internal.capture_policy_changes for insert to reserve_capture_manager
  with check(reserve_internal.can_manage_capture(tenant_id) and actor_user_id=reserve_internal.schedule_actor()
    and membership_id=reserve_internal.current_membership_id(tenant_id));

alter table reserve_internal.assisted_capture_policy add column approval_revision integer,
  add foreign key(tenant_id,approval_revision) references reserve_internal.capture_policy_changes(tenant_id,revision);
grant select(tenant_id,purpose,channel,approval_revision),insert(tenant_id,purpose,channel,approval_revision),delete
  on reserve_internal.assisted_capture_policy to reserve_capture_manager;
create policy capture_registry_read on reserve_internal.assisted_capture_policy for select to reserve_capture_manager
  using(reserve_internal.can_manage_capture(tenant_id));
create policy capture_registry_approve on reserve_internal.assisted_capture_policy for insert to reserve_capture_manager
  with check(reserve_internal.can_manage_capture(tenant_id) and approval_revision is not null);
create policy capture_registry_withdraw on reserve_internal.assisted_capture_policy for delete to reserve_capture_manager
  using(reserve_internal.can_manage_capture(tenant_id));

create function reserve_internal.capture_routes() returns text[]
language sql immutable security invoker set search_path='' as $$
  select array_agg(p||'.'||c order by p,c)
  from unnest(array['booking_terms','cancellation','privacy_notice','service_acknowledgement','required_consent']) p
  cross join unnest(array['telephone','in_person']) c
$$;
create function reserve_internal.capture_stamp(target uuid,expected integer,request_key uuid,routes text[]) returns text
language sql stable strict security definer set search_path='' as $$
  select reserve_internal.assisted_mac(jsonb_build_array('capture-policy-v1',target,
    reserve_internal.schedule_actor(),expected,request_key,routes))
$$;
alter function reserve_internal.capture_stamp(uuid,integer,uuid,text[]) owner to reserve_booking_executor;

create function reserve_internal.capture_configuration(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare current_revision integer; approved text[]; history jsonb;
begin
  if not reserve_internal.can_manage_capture(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  select coalesce(max(revision),0) into current_revision from reserve_internal.capture_policy_changes where tenant_id=target;
  select coalesce(array_agg(purpose||'.'||channel order by purpose,channel),'{}') into approved
    from reserve_internal.assisted_capture_policy where tenant_id=target;
  select coalesce(jsonb_agg(to_jsonb(e) order by revision desc),'[]') into history from
    (select revision,revision-1 as previous_revision,previous_routes,resulting_routes,actor_user_id,membership_id,decided_at
       from reserve_internal.capture_policy_changes where tenant_id=target order by revision desc limit 20) e;
  return jsonb_build_object('routes',reserve_internal.capture_routes(),'approved',approved,'revision',current_revision,
    'actions',array['approve','withdraw'],'history',history);
end $$;

create function reserve_internal.capture_decision(target uuid,expected integer,request_key uuid,routes text[],mode text,review text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); normalized text[]; before_routes text[]; current_revision integer;
  proof text; decision reserve_internal.capture_policy_changes;
begin
  if not reserve_internal.can_manage_capture(target) then raise exception using errcode='PT403',message='unauthorized'; end if;
  if request_key is null or expected is null or expected<0 or expected>=2147483647 or routes is null
    or cardinality(routes)>10 or coalesce(array_ndims(routes),1)<>1 or array_position(routes,null) is not null
    or not routes <@ reserve_internal.capture_routes() or mode is null or mode not in ('review','commit','receipt')
    then raise exception using errcode='PT400',message='invalid_request'; end if;
  select coalesce(array_agg(distinct r order by r),'{}') into normalized from unnest(routes) r;
  if cardinality(normalized)<>cardinality(routes) then raise exception using errcode='PT400',message='invalid_request'; end if;
  proof:=reserve_internal.capture_stamp(target,expected,request_key,normalized);
  if (mode='review' and review is not null) or (mode<>'review' and review is distinct from proof)
    then raise exception using errcode='PT409',message='request_conflict'; end if;
  select * into decision from reserve_internal.capture_policy_changes c where c.tenant_id=target and c.actor_user_id=actor
    and c.request_key=capture_decision.request_key;
  if found then
    if decision.revision<>expected+1 or decision.resulting_routes<>normalized or mode='review'
      then raise exception using errcode='PT409',message='request_conflict'; end if;
  elsif mode='receipt' then
    return jsonb_build_object('recorded',false);
  else
    select coalesce(max(revision),0) into current_revision from reserve_internal.capture_policy_changes where tenant_id=target;
    if current_revision<>expected then raise exception using errcode='PT409',message='stale_revision'; end if;
    select coalesce(array_agg(purpose||'.'||channel order by purpose,channel),'{}') into before_routes
      from reserve_internal.assisted_capture_policy where tenant_id=target;
    if before_routes=normalized then raise exception using errcode='PT409',message='unchanged_routes'; end if;
    if mode='review' then return jsonb_build_object('previous',before_routes,'proposed',normalized,'revision',expected,'review',proof); end if;
    if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
    insert into reserve_internal.capture_policy_changes(tenant_id,revision,actor_user_id,membership_id,request_key,previous_routes,resulting_routes)
      values(target,expected+1,actor,reserve_internal.current_membership_id(target),request_key,before_routes,normalized) returning * into decision;
    delete from reserve_internal.assisted_capture_policy where tenant_id=target and not (purpose||'.'||channel=any(normalized));
    insert into reserve_internal.assisted_capture_policy(tenant_id,purpose,channel,approval_revision)
      select target,split_part(r,'.',1),split_part(r,'.',2),decision.revision from unnest(normalized) r where not(r=any(before_routes));
  end if;
  return jsonb_build_object('recorded',true,'revision',decision.revision,'request_key',decision.request_key,
    'previous',decision.previous_routes,'approved',decision.resulting_routes,'actor',decision.actor_user_id,
    'membership',decision.membership_id,'at',decision.decided_at);
exception when unique_violation then raise exception using errcode='40001',message='retry_transaction';
end $$;

grant select(tenant_id,revision) on reserve_internal.capture_policy_changes to reserve_booking_executor;
create policy booking_capture_revision on reserve_internal.capture_policy_changes for select to reserve_booking_executor
  using(reserve_internal.operator_can_book(tenant_id));
create or replace function reserve_internal.creation_requirements(target uuid,customer uuid,service uuid,location uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare form jsonb; items jsonb; dest text; row record; item_count integer:=0; channels jsonb;
 has_policy boolean:=false; policy_version integer; can_read boolean; can_answer boolean; can_record boolean;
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
     has_policy:=true;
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
 -- Only assisted forms evaluating a policy acquire the v51 generation binding.
 if has_policy then
   select coalesce(max(revision),0) into policy_version from reserve_internal.capture_policy_changes where tenant_id=target;
   return form||jsonb_build_object('version',reserve_internal.assisted_mac(
     jsonb_build_array('requirements-policy-v51',target,customer,service,location,form,policy_version)));
 end if;
 return form||jsonb_build_object('version',reserve_internal.assisted_mac(jsonb_build_array('requirements',target,customer,service,location,form)));
exception when sqlstate 'P5400' or data_exception then raise exception using errcode='PT409',message='evidence_required';
end$$;


-- New responses can reference their approving decision. An imported approval, like a
-- historical response, has no known management event. Public evidence stays independent.
alter table reserve_internal.booking_consent_evidence add column approval_revision integer,
  add foreign key(tenant_id,approval_revision) references reserve_internal.capture_policy_changes(tenant_id,revision);
create function reserve_internal.bind_capture_revision() returns trigger
language plpgsql security invoker set search_path='' as $$
begin
  select p.approval_revision into strict new.approval_revision
    from reserve_internal.booking_form_revisions r join reserve_internal.assisted_capture_policy p
      on p.tenant_id=r.tenant_id and p.purpose=r.kind and p.channel=new.channel
    where r.tenant_id=new.tenant_id and r.item_id=new.item_id and r.revision=new.revision;
  return new;
end $$;
create trigger bind_capture_revision before insert on reserve_internal.booking_consent_evidence
  for each row when (new.channel in ('telephone','in_person')) execute function reserve_internal.bind_capture_revision();
revoke all on function reserve_internal.can_manage_capture(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.can_manage_capture(uuid) to reserve_capture_manager;
revoke all on function reserve_internal.capture_routes() from public,anon,authenticated,service_role;
grant execute on function reserve_internal.capture_routes() to reserve_capture_manager;
revoke all on function reserve_internal.capture_stamp(uuid,integer,uuid,text[]) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.capture_stamp(uuid,integer,uuid,text[]) to reserve_capture_manager;
revoke all on function reserve_internal.bind_capture_revision() from public,anon,authenticated,service_role;
alter function reserve_internal.capture_configuration(uuid) owner to reserve_capture_manager;
create function public.reserve_capture_configuration(target uuid) returns jsonb
language sql stable security invoker set search_path='' as $$
  select reserve_internal.capture_configuration(target)
$$;
revoke all on function reserve_internal.capture_configuration(uuid), public.reserve_capture_configuration(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.capture_configuration(uuid), public.reserve_capture_configuration(uuid) to authenticated;
alter function reserve_internal.capture_decision(uuid,integer,uuid,text[],text,text) owner to reserve_capture_manager;
create function public.reserve_capture_decision(target uuid,expected integer,request_key uuid,routes text[],mode text,review text) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.capture_decision(target,expected,request_key,routes,mode,review)
$$;
revoke all on function reserve_internal.capture_decision(uuid,integer,uuid,text[],text,text), public.reserve_capture_decision(uuid,integer,uuid,text[],text,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.capture_decision(uuid,integer,uuid,text[],text,text), public.reserve_capture_decision(uuid,integer,uuid,text[],text,text) to authenticated;
revoke create on schema reserve_internal from reserve_capture_manager,reserve_booking_executor;
revoke reserve_capture_manager,reserve_booking_executor from postgres;
notify pgrst,'reload schema';
commit;
