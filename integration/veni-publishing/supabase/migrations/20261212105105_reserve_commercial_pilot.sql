-- Joint Website / Account / Commercial review candidate. No supplier, offer,
-- staff appointments, verifier credentials or usable release capacity are seeded.
begin;
create table reserve_internal.workspace_applications (
  tenant_id uuid primary key references reserve.tenants(id),
  organisation_name text not null check (length(btrim(organisation_name)) between 1 and 120),
  requested_by uuid not null,
  requested_at timestamptz not null default clock_timestamp()
);
alter table reserve_internal.workspace_applications enable row level security;
revoke all on reserve_internal.workspace_applications from public,anon,authenticated,service_role;

create table reserve_internal.workspace_release (
  singleton boolean primary key default true check(singleton),
  policy uuid not null references veni_entitlement.policy,
  max_open integer not null check(max_open >= 0)
);
create table reserve_internal.workspace_reviewers (
  principal name primary key, person uuid unique not null references auth.users,
  duty text not null check(duty in ('verify','review','consume'))
);
create table reserve_internal.workspace_events (
  sequence bigint generated always as identity primary key,
  tenant_id uuid not null references reserve_internal.workspace_applications,
  action text not null, actor text not null, evidence uuid not null,
  proof text not null, result uuid, binding_verification uuid, at timestamptz not null default clock_timestamp(),
  unique(tenant_id,evidence)
);
alter table reserve_internal.workspace_applications add column generation bigint not null default 0;
alter table reserve_internal.workspace_applications add column selected_account uuid references veni_billing.account;
alter table reserve_internal.workspace_release enable row level security;
alter table reserve_internal.workspace_reviewers enable row level security;
alter table reserve_internal.workspace_events enable row level security;
revoke all on reserve_internal.workspace_release,reserve_internal.workspace_reviewers,reserve_internal.workspace_events
 from public,anon,authenticated,service_role;
create trigger immutable_event before update or delete or truncate on reserve_internal.workspace_events
 for each statement execute function veni_billing.immutable_history();

-- Membership is cluster-wide, even when rehearsing on a private database clone.
-- Keep authority from other grantors untouched. An administrator that already
-- has ownership privileges needs no temporary membership at all.
create temporary table m629_ddl_roles on commit drop as
select r.rolname, m.roleid is not null as had_own_grant,m.inherit_option,m.set_option,
 not (pg_has_role(current_user,r.oid,'USAGE') and pg_has_role(current_user,r.oid,'SET')) as needs_membership,
 has_schema_privilege(r.oid,'reserve_internal','CREATE') as had_create
from pg_roles r left join pg_auth_members m on m.roleid=r.oid and m.member=current_user::regrole and m.grantor=current_user::regrole
where r.rolname in ('veni_entitlement_executor','veni_entitlement_adapter','reserve_dispatcher');
do $roles$ declare r record; begin
 for r in select * from pg_temp.m629_ddl_roles where needs_membership loop
   execute format('grant %I to current_user with inherit true granted by current_user',r.rolname);
   execute format('grant %I to current_user with set true granted by current_user',r.rolname);
 end loop;
end $roles$;
-- The private migration-owner routines read the configured offer and call
-- canonical instructions. The officers' book and duty checks use session_user.
grant usage on schema veni_entitlement to postgres;
grant select on veni_entitlement.policy,veni_entitlement.lifecycle,veni_entitlement.entitlement_grant to postgres;
grant execute on function veni_entitlement.review(uuid,uuid,uuid,uuid,text,text),
 veni_entitlement.apply_instruction(uuid,uuid),veni_entitlement.change_state(uuid,uuid,integer,text,uuid,text,text) to postgres;
do $schema$ declare r record; begin
 for r in select * from pg_temp.m629_ddl_roles where rolname<>'reserve_dispatcher' and not had_create loop
   execute format('grant create on schema reserve_internal to %I',r.rolname);
 end loop;
end $schema$;
grant usage on schema reserve_internal to veni_entitlement_adapter;
grant usage on schema veni_account_entitlements to veni_entitlement_executor;
grant select on veni_account_entitlements.reserve_businesses to veni_entitlement_executor;
create policy workspace_verified_binding on veni_account_entitlements.reserve_businesses for select to veni_entitlement_executor using(true);
grant select on reserve_internal.workspace_events to veni_entitlement_executor;
create policy consumed_pilot on reserve_internal.workspace_events for select to veni_entitlement_executor using(action='consume');
grant select on reserve_internal.workspace_release to veni_entitlement_executor;
create policy pilot_release_read on reserve_internal.workspace_release for select to veni_entitlement_executor using(true);

-- A signed-off source can be inspected before activation. The accepted
-- decision runs under READ COMMITTED before opening and issuing any permit.
create function reserve_internal.pilot_until(t uuid) returns timestamptz
language sql stable security definer set search_path='' as $$
 select max(upper(p.validity)) from reserve_internal.workspace_release r
 join veni_entitlement.policy p on p.id=r.policy and p.product='reserve' and p.capability='workspace' and p.basis='pilot'
 join veni_entitlement.entitlement_grant g on g.policy=p.id
 where exists(select from veni_account_entitlements.reserve_businesses ab where ab.business_id=t and ab.organization_id=(g.scope).organisation)
 and exists(select from reserve_internal.workspace_events e where e.tenant_id=t and e.action='consume' and e.result=g.id)
 and (g.scope).reserve_business=t and g.instruction is not null and g.purchase is null
 and p.validity @> clock_timestamp() and veni_entitlement.current_scope(g.scope,p.product,p.capability)
 and coalesce((select l.action from veni_entitlement.lifecycle l where l.grant_id=g.id
   order by l.revision desc limit 1),'resume')='resume'
$$;
alter function reserve_internal.pilot_until(uuid) owner to veni_entitlement_executor;
revoke all on function reserve_internal.pilot_until(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.pilot_until(uuid) to postgres;
create function reserve_internal.commercial_decision(t uuid) returns boolean
language sql volatile security definer set search_path='' as $$
 select (d->>'status'='ALLOWED' and d->>'product'='reserve' and d->>'capability'='workspace'
  and d->>'target'=t::text and (d->>'decision')::uuid is not null)
 from veni_entitlement.decide('reserve','workspace',t) d
$$;
alter function reserve_internal.commercial_decision(uuid) owner to veni_entitlement_adapter;
revoke all on function reserve_internal.commercial_decision(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.commercial_decision(uuid) to postgres;

-- Every lifecycle revision fences previously issued permits in the same transaction.
create function reserve_internal.invalidate_workspace() returns trigger
language plpgsql security definer set search_path='' as $$
declare business uuid;
begin
 if tg_op='TRUNCATE' then
   update reserve_internal.workspace_applications set generation=generation+1; return null;
 elsif tg_table_schema='veni_entitlement' then
   select (g.scope).reserve_business into business from veni_entitlement.entitlement_grant g where g.id=new.grant_id;
 elsif tg_table_schema='veni_billing' then business:=old.reserve_business;
 elsif tg_table_schema='veni_account_entitlements' then business:=old.business_id;
 else
   update reserve_internal.workspace_applications set generation=generation+1;
   return null;
 end if;
 update reserve_internal.workspace_applications set generation=generation+1 where tenant_id=business;
 return null;
end $$;
revoke all on function reserve_internal.invalidate_workspace() from public,anon,authenticated,service_role;
create trigger reserve_lifecycle_revision after insert on veni_entitlement.lifecycle
 for each row execute function reserve_internal.invalidate_workspace();
create trigger reserve_binding_revision after update or delete on veni_billing.environment
 for each row execute function reserve_internal.invalidate_workspace();
create trigger reserve_policy_revision after insert or update or delete or truncate on reserve_internal.workspace_release
 for each statement execute function reserve_internal.invalidate_workspace();
create trigger reserve_org_binding_revision after update or delete on veni_account_entitlements.reserve_businesses
 for each row execute function reserve_internal.invalidate_workspace();
create trigger reserve_org_binding_truncate after truncate on veni_account_entitlements.reserve_businesses
 for each statement execute function reserve_internal.invalidate_workspace();
create trigger reserve_binding_truncate after truncate on veni_billing.environment
 for each statement execute function reserve_internal.invalidate_workspace();

alter table reserve_internal.desk_permits add column commercial_generation bigint;
alter table reserve_internal.desk_permits add column entitled_until timestamptz;
create function reserve_internal.workspace_permit() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 select a.generation into new.commercial_generation from reserve_internal.workspace_applications a
   where a.tenant_id=new.tenant for share;
 if not found then return new; end if;
 new.entitled_until:=reserve_internal.pilot_until(new.tenant);
 if new.entitled_until is null or not exists(select from reserve_internal.named_desk_envelopes n where n.tenant_id=new.tenant and
   (select count(distinct m.id) from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id
    join reserve.roles role on role.id=mr.role_id and role.kind='SYSTEM' and role.code='reception'
    where m.id in(n.first_membership,n.second_membership) and m.tenant_id=n.tenant_id and m.status='ACTIVE')=2)
   or not exists(select from reserve_internal.workspace_release r
   where r.max_open >= (select count(*) from reserve_internal.desk_installations where accepting))
   or reserve_internal.commercial_decision(new.tenant) is not true then
   raise insufficient_privilege using message='workspace_unavailable';
 end if;
 new.expires_at:=least(new.expires_at,new.entitled_until);
 if new.expires_at<=clock_timestamp() then raise exception using errcode='PT503',message='dispatch_expired'; end if;
 return new;
end $$;
revoke all on function reserve_internal.workspace_permit() from public,anon,authenticated,service_role;
create trigger commercial_permit before insert on reserve_internal.desk_permits
 for each row execute function reserve_internal.workspace_permit();

create function reserve_internal.workspace_write_guard(t uuid,k uuid,cmd text) returns void
language plpgsql volatile security definer set search_path='' as $$
declare revision bigint;
begin
 select a.generation into revision from reserve_internal.workspace_applications a where a.tenant_id=t for share;
 if not found then return; end if;
 if not exists(select from reserve_internal.named_desk_envelopes e join reserve_internal.desk_installations i on i.tenant=e.tenant_id
   where e.tenant_id=t and i.accepting and reserve_internal.permitted_named_desk(t,e.location_id,'NAMED')) or reserve_internal.pilot_until(t) is null or not exists(select from reserve_internal.desk_permits p
   where p.tenant=t and p.actor=reserve_internal.authenticated_session_user() and p.intent=k and p.command=cmd
   and p.commercial_generation=revision and p.entitled_until>clock_timestamp()
   and p.proof::text=current_setting('request.headers',true)::jsonb->>'x-reserve-permit') then
   raise insufficient_privilege using message='workspace_unavailable'; end if;
 insert into reserve_internal.workspace_consumptions(transaction_id,tenant,actor,intent,expires_at)
 select pg_current_xact_id(),p.tenant,p.actor,p.intent,p.entitled_until from reserve_internal.desk_permits p
 where p.tenant=t and p.intent=k and p.command=cmd and p.commercial_generation=revision;
end $$;
revoke all on function reserve_internal.workspace_write_guard(uuid,uuid,text) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.workspace_write_guard(uuid,uuid,text) to reserve_dispatcher;
do $$ declare f regprocedure:='reserve_internal.consume_desk_permit(uuid,uuid,text)'::regprocedure;
 body text:=pg_get_functiondef(f); marker text:='if reserve_internal.permitted_named_desk(t,null,null) is null then return; end if;';
begin
 if array_length(string_to_array(body,marker),1)<>2 then raise exception 'unexpected admission contract'; end if;
 execute replace(body,marker,'perform reserve_internal.workspace_write_guard(t,k,cmd);'||chr(10)||'  '||marker);
end $$;
create function reserve_internal.workspace_expiry() returns trigger language plpgsql set search_path='' as $$
begin
 if old.entitled_until<=clock_timestamp() and old.proof::text=current_setting('request.headers',true)::jsonb->>'x-reserve-permit' then
   raise insufficient_privilege using message='workspace_expired'; end if;
 return null;
end $$;
revoke all on function reserve_internal.workspace_expiry() from public,anon,authenticated,service_role;
create constraint trigger workspace_expiry after delete on reserve_internal.desk_permits deferrable initially deferred
 for each row execute function reserve_internal.workspace_expiry();

-- The authority console authenticates each reviewer on its own private database
-- connection. A public OAuth session never acquires any of these roles.
create function reserve_internal.workspace_review(target uuid, step text, reference uuid, digest text)
returns uuid language plpgsql security definer set search_path='' as $$
declare a reserve_internal.workspace_applications; appointee reserve_internal.workspace_reviewers;
  rel reserve_internal.workspace_release; policy veni_entitlement.policy; book_supplier uuid;
  prior reserve_internal.workspace_events; last_step text; mandate uuid; org uuid; payer uuid; party uuid;
  environment_id uuid; instruction uuid; current_grant uuid; outcome uuid; expected integer;
begin
 select * into appointee from reserve_internal.workspace_reviewers where principal=session_user;
 if appointee.person is null or not (case appointee.duty
   when 'verify' then step in ('verify','reject') and pg_has_role(session_user,'veni_mandate_verifier','member')
   when 'review' then step in ('approve','decline','suspend','resume','revoke') and pg_has_role(session_user,'veni_entitlement_reviewer','member')
   when 'consume' then step='consume' and pg_has_role(session_user,'veni_entitlement_consumer','member') else false end)
 then raise insufficient_privilege; end if;
 select * into a from reserve_internal.workspace_applications where tenant_id=target for update;
 if not found or exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id
   join reserve.roles r on r.id=mr.role_id where m.tenant_id=target and m.user_id=appointee.person and r.code='owner')
   or a.requested_by=appointee.person then raise insufficient_privilege; end if;
 if reference is null or digest is null or digest !~ '^[a-f0-9]{64}$' then raise invalid_parameter_value; end if;
 select * into prior from reserve_internal.workspace_events where tenant_id=target and evidence=reference;
 if found then
   if prior.action<>step or prior.actor<>session_user or prior.proof is distinct from digest then raise exception 'Review conflict'; end if;
   return prior.result;
 end if;
 select action into last_step from reserve_internal.workspace_events where tenant_id=target
   and action in ('verify','reject','approve','decline','consume','suspend','resume','revoke','withdraw','resubmit') order by sequence desc limit 1;
 select * into strict rel from reserve_internal.workspace_release;
 select p.* into strict policy from veni_entitlement.policy p where p.id=rel.policy and p.product='reserve' and p.capability='workspace' and p.basis='pilot';
 select supplier into strict book_supplier from veni_finance.book where id=policy.book;
 if step in ('verify','approve','consume','resume') and not policy.validity @> clock_timestamp() then
   raise exception 'Offer expired'; end if;
 if step in ('verify','reject','approve','consume') and not exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id
   join reserve.roles r on r.id=mr.role_id where m.tenant_id=target and m.user_id=a.requested_by and m.status='ACTIVE' and r.code='owner')
 then raise insufficient_privilege; end if;
 if step in ('verify','reject') then
   if last_step is not null and last_step<>'resubmit' then raise exception 'Application already reviewed'; end if;
   if step='verify' then
     select rb.organization_id into org from veni_account_entitlements.reserve_businesses rb where rb.business_id=target for share;
     if exists(select from veni_billing.environment e where e.reserve_business=target) then
       select e.id,e.verification into strict outcome,mandate from veni_billing.environment e
       join veni_billing.account b on b.id=e.account_id join veni_billing.party o on o.id=b.owner_id
       where e.reserve_business=target and e.organisation_id=org and e.active and o.login_id=a.requested_by
       and b.supplier_id=book_supplier and (a.selected_account is null or a.selected_account=b.id) for share of e,b;
     else
       if org is null and a.selected_account is null then
         org:=gen_random_uuid();
         insert into veni_account_entitlements.organizations values(org);
         payer:=veni_billing.open_organisation(book_supplier,org,a.requested_by,reference);
       else
         select b.id,c.organisation_id into strict payer,org from veni_billing.account b join veni_billing.party c on c.id=b.customer_id
         join veni_billing.party o on o.id=b.owner_id where (a.selected_account is null or b.id=a.selected_account)
         and (org is null or c.organisation_id=org) and o.login_id=a.requested_by and b.kind='organisation'
         and b.supplier_id=book_supplier for share of b;
       end if;
       select customer_id into strict party from veni_billing.account where id=payer;
       insert into veni_account_entitlements.reserve_businesses(business_id,organization_id) values(target,org) on conflict(business_id) do nothing;
       if not exists(select from veni_account_entitlements.reserve_businesses rb where rb.business_id=target and rb.organization_id=org) then raise insufficient_privilege; end if;
       insert into veni_billing.environment(account_id,customer_id,organisation_id,reserve_business,verification)
         values(payer,party,org,target,reference) returning id,verification into outcome,mandate;
     end if;
   end if;
 elsif step in ('approve','decline') then
   if last_step is distinct from 'verify' and last_step is distinct from 'resubmit' then raise exception 'Verified mandate required'; end if;
   select e.account_id,e.id into strict payer,environment_id from veni_billing.environment e
   join veni_account_entitlements.reserve_businesses rb on rb.business_id=e.reserve_business and rb.organization_id=e.organisation_id
   join veni_billing.account b on b.id=e.account_id join veni_billing.party o on o.id=b.owner_id
   where e.reserve_business=target and e.active and o.login_id=a.requested_by and b.supplier_id=book_supplier
   and exists(select from reserve_internal.workspace_events v where v.tenant_id=target and v.action='verify'
     and v.result=e.id and v.binding_verification=e.verification) for share of e,b;
   if step='approve' then outcome:=veni_entitlement.review(policy.book,policy.id,payer,environment_id,digest,'VR-M629-SYNTH-001 independent pilot review'); end if;
 elsif step='consume' then
   if last_step is distinct from 'approve' then raise exception 'Separate review required'; end if;
   select result into strict instruction from reserve_internal.workspace_events where tenant_id=target and action='approve' order by sequence desc limit 1;
   outcome:=veni_entitlement.apply_instruction(policy.book,instruction);
 else
   select result into strict current_grant from reserve_internal.workspace_events where tenant_id=target and action='consume' order by sequence desc limit 1;
   select coalesce(max(revision),0) into expected from veni_entitlement.lifecycle where lifecycle.grant_id=current_grant;
   perform veni_entitlement.change_state(policy.book,current_grant,expected,step,reference,'VR-M629-SYNTH-001 independent lifecycle review',digest);
   outcome:=current_grant;
 end if;
 insert into reserve_internal.workspace_events(tenant_id,action,actor,evidence,result,proof,binding_verification) values(target,step,session_user,reference,outcome,digest,mandate);
 return outcome;
end $$;

revoke all on function reserve_internal.workspace_review(uuid,text,uuid,text) from public,anon,authenticated,service_role;
grant usage on schema reserve_internal to veni_mandate_verifier,veni_entitlement_reviewer,veni_entitlement_consumer;
grant execute on function reserve_internal.workspace_review(uuid,text,uuid,text) to veni_mandate_verifier,veni_entitlement_reviewer,veni_entitlement_consumer;

create function reserve_internal.workspace_status(t uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=reserve_internal.authenticated_session_user(); a reserve_internal.workspace_applications; e text;
 approved boolean; seats jsonb; orgs jsonb; opened boolean; tenant_state text;
begin
 if reserve_internal.onboarding_owner(t) is not true then raise insufficient_privilege; end if;
 select * into a from reserve_internal.workspace_applications where tenant_id=t;
 select status into strict tenant_state from reserve.tenants where id=t;
 select action into e from reserve_internal.workspace_events where tenant_id=t order by sequence desc limit 1;
 approved:=reserve_internal.pilot_until(t) is not null;
 select coalesce(jsonb_agg(jsonb_build_object('id',b.id,'label',coalesce(b.billing_reference,'Verified organisation '||left(c.organisation_id::text,8))) order by b.id),'[]') into orgs
 from veni_billing.account b join veni_billing.party c on c.id=b.customer_id join veni_billing.party o on o.id=b.owner_id
 where o.login_id=actor and b.kind='organisation' and exists(select from reserve_internal.workspace_release rel
 join veni_entitlement.policy p on p.id=rel.policy join veni_finance.book bk on bk.id=p.book where bk.supplier=b.supplier_id);
 select coalesce(jsonb_agg(jsonb_build_object('id',m.id,'label',u.email) order by m.id),'[]') into seats
 from reserve.memberships m join auth.users u on u.id=m.user_id join reserve.membership_roles mr on mr.membership_id=m.id
 join reserve.roles r on r.id=mr.role_id where m.tenant_id=t and m.status='ACTIVE' and r.kind='SYSTEM' and r.code='reception'
 and u.deleted_at is null;
 select i.accepting and exists(select from reserve_internal.named_desk_envelopes n where n.tenant_id=i.tenant
   and (select count(*) from jsonb_array_elements(seats) seat where (seat->>'id')::uuid in(n.first_membership,n.second_membership))=2)
 into opened from reserve_internal.desk_installations i where i.tenant=t;
 return jsonb_build_object('organisation_name',a.organisation_name,'accounts',orgs,'seats',seats,
 'phase',case when a.tenant_id is null then 'draft' when (select action from reserve_internal.workspace_events where tenant_id=t and action in ('withdraw','resubmit') order by sequence desc limit 1)='withdraw' then case when exists(select from reserve_internal.workspace_events where tenant_id=t and action='consume') then 'closed' else 'withdrawn' end
 when e in ('reject','decline') then 'declined' when e='revoke' then 'revoked' when e='suspend' then 'suspended'
 when not exists(select from reserve_internal.workspace_release rel join veni_entitlement.policy p on p.id=rel.policy and p.validity @> clock_timestamp()) then 'offer_unavailable'
 when not exists(select from veni_billing.environment env join reserve_internal.workspace_events v on v.result=env.id and v.binding_verification=env.verification
   where env.reserve_business=t and env.active and v.tenant_id=t and v.action='verify') then 'verification'
 when e='approve' then 'consumption' when not approved and exists(select from reserve_internal.workspace_events where tenant_id=t and action='consume') then 'ineligible'
 when not approved then 'review' when tenant_state='SETUP' then 'eligible' when opened then 'open' else 'configuration' end);
end $$;
revoke all on function reserve_internal.workspace_status(uuid) from public,anon,authenticated,service_role;

create function reserve_internal.workspace_setup(target uuid, action text, label text, account_id uuid, first_seat uuid, second_seat uuid, operation uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.authenticated_session_user(); a reserve_internal.workspace_applications;
 previous reserve_internal.workspace_events; prior text; phase text; location uuid; roster integer; room integer;
begin
 if reserve_internal.onboarding_owner(target) is not true then raise insufficient_privilege; end if;
 if action='status' then return reserve_internal.workspace_status(target); end if;
 if operation is null or action is null or action not in ('apply','activate','open','withdraw','resubmit') then raise invalid_parameter_value; end if;
 perform pg_advisory_xact_lock(hashtextextended('reserve:commercial:'||target::text,0));
 select * into a from reserve_internal.workspace_applications where tenant_id=target for update;
 select * into previous from reserve_internal.workspace_events where tenant_id=target and evidence=operation;
 if found then
   if previous.actor<>actor::text or previous.action<>action or previous.proof is distinct from md5(jsonb_build_array(label,account_id,first_seat,second_seat)::text) then raise exception using errcode='PT409',message='operation_conflict'; end if;
   return reserve_internal.workspace_status(target);
 end if;
 if action='apply' then
   if not exists(select from reserve.tenants where id=target and status='SETUP') then raise insufficient_privilege; end if;
   if a.tenant_id is not null then raise exception using errcode='PT409',message='application_exists'; end if;
   if account_id is not null and not exists(select from jsonb_array_elements(reserve_internal.workspace_status(target)->'accounts') v where v->>'id'=account_id::text) then raise insufficient_privilege; end if;
   if label is null or length(btrim(label)) not between 1 and 120 or label ~ '[[:cntrl:]]' then raise invalid_parameter_value; end if;
   insert into reserve_internal.workspace_applications(tenant_id,organisation_name,requested_by,selected_account)
   values(target,btrim(label),actor,account_id);
 else
   if a.tenant_id is null then raise insufficient_privilege; end if;
   phase:=reserve_internal.workspace_status(target)->>'phase';
   if action='activate' then
     if phase<>'eligible' then raise exception using errcode='PT409',message='eligibility_required'; end if;
     if current_setting('transaction_isolation')<>'serializable' or reserve_internal.pilot_until(target) is null then raise insufficient_privilege; end if;
     update reserve.tenants set status='ACTIVE' where id=target and status='SETUP';
     if not found then raise insufficient_privilege; end if;
   elsif action='open' then
     if phase<>'configuration' or reserve_internal.commercial_decision(target) is not true then raise insufficient_privilege; end if;
     select max_open into strict room from reserve_internal.workspace_release for update;
     if (select count(*) from reserve_internal.desk_installations where accepting and tenant<>target)>=room then raise exception using errcode='PT409',message='release_capacity'; end if;
     if first_seat=second_seat or (select count(*) from jsonb_array_elements(reserve_internal.workspace_status(target)->'seats') s
       where (s->>'id')::uuid in (first_seat,second_seat))<>2 then raise exception using errcode='PT422',message='two_receptionists_required'; end if;
     select count(*) into roster from reserve_internal.staff_members where tenant_id=target and status='ACTIVE';
     if roster not between 1 and 5 or (select count(*) from reserve_internal.locations where tenant_id=target and status='ACTIVE')<>1 then
       raise exception using errcode='PT422',message='operating_limits'; end if;
     select id into strict location from reserve_internal.locations where tenant_id=target and status='ACTIVE';
     if not exists(select from (select default_mode,suspended from reserve_internal.booking_admission_changes where tenant_id=target order by revision desc limit 1) b where b.default_mode='STAFF_ONLY' and b.suspended)
       or not exists(select from reserve_internal.services where tenant_id=target and status='ACTIVE')
       or exists(select from reserve_internal.staff_members s where tenant_id=target and status='ACTIVE' and not exists(select from reserve_internal.operator_booking_policies p where p.tenant_id=target and p.staff_id=s.id))
       or exists(select from reserve_internal.staff_members p where p.tenant_id=target and p.status='ACTIVE' and not exists(
         select from (select week from reserve_internal.practitioner_schedule_revisions h where h.tenant_id=target and h.staff_id=p.id order by revision desc limit 1) h,
         lateral jsonb_array_elements(h.week) d where jsonb_array_length(d)>0))
       or exists(select from reserve_internal.services s where s.tenant_id=target and s.status='ACTIVE' and not exists(
         select from reserve_internal.staff_members p
         join reserve_internal.eligibility_links ss on ss.tenant_id=p.tenant_id and ss.staff_id=p.id and ss.service_id=s.id and ss.kind='STAFF_SERVICE' and ss.enabled
         join reserve_internal.eligibility_links b on b.tenant_id=p.tenant_id and b.staff_id=p.id and b.location_id=location and b.kind='STAFF_LOCATION' and b.enabled
         join reserve_internal.eligibility_links c on c.tenant_id=p.tenant_id and c.service_id=s.id and c.location_id=location and c.kind='SERVICE_LOCATION' and c.enabled
         where p.tenant_id=target and p.status='ACTIVE'))
       or exists(select from reserve_internal.operator_booking_policies where tenant_id=target and external_busy_required)
       or exists(select from reserve_internal.operator_booking_locations where tenant_id=target and (hours_required or capacity_required))
       or exists(select from reserve_internal.operator_booking_services where tenant_id=target and resources_required)
       or not exists(select from reserve_internal.operator_booking_locations l where l.tenant_id=target and l.location_id=location)
       or exists(select from reserve_internal.services s where tenant_id=target and status='ACTIVE' and not exists(select from reserve_internal.operator_booking_services os where os.tenant_id=target and os.service_id=s.id and os.location_id=location))
       then raise exception using errcode='PT422',message='configure_scheduling'; end if;
     insert into reserve_internal.named_desk_envelopes(tenant_id,location_id,first_membership,second_membership) values(target,location,first_seat,second_seat)
       on conflict(tenant_id) do update set location_id=excluded.location_id,first_membership=excluded.first_membership,second_membership=excluded.second_membership;
     insert into reserve_internal.desk_installations(tenant) values(target) on conflict do nothing;
     update reserve_internal.desk_installations set accepting=true where tenant=target;
   elsif action='withdraw' then
     update reserve_internal.desk_installations set accepting=false where tenant=target;
     update reserve_internal.workspace_applications set generation=generation+1 where tenant_id=target;
   elsif phase not in ('declined','withdrawn') or exists(select from reserve_internal.workspace_events ev where ev.tenant_id=target and ev.action='revoke') then raise exception using errcode='PT409',message='application_state'; end if;
 end if;
 insert into reserve_internal.workspace_events(tenant_id,action,actor,evidence,proof)
 values(target,action,actor::text,operation,md5(jsonb_build_array(label,account_id,first_seat,second_seat)::text));
 return reserve_internal.workspace_status(target);
end $$;
-- Commercial's reviewed grant already exists before sponsorship can be evaluated.
-- This transaction establishes only private tenant identity. Opening the desk and
-- obtaining a writer permit each require a fresh canonical sponsorship decision.
create function public.reserve_activate_private_workspace(target uuid,operation uuid)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
 select reserve_internal.workspace_setup(target,'activate',null,null,null,null,operation)
$$;
revoke all on function public.reserve_activate_private_workspace(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_activate_private_workspace(uuid,uuid) to authenticated;
create function public.reserve_workspace_setup(target uuid,action text,label text,account_id uuid,first_seat uuid,second_seat uuid,operation uuid)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='read committed' as $$
 select reserve_internal.workspace_setup(target,action,label,account_id,first_seat,second_seat,operation)
$$;
revoke all on function reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid),public.reserve_workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid),public.reserve_workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid) to authenticated;

create function reserve_internal.workspace_review_queue()
returns table(application uuid,organisation text,applicant uuid,selected_payer uuid,last_action text) language sql stable security definer set search_path='' as $$
 select a.tenant_id,a.organisation_name,a.requested_by,a.selected_account,last.action from reserve_internal.workspace_applications a
 cross join lateral (select e.action from reserve_internal.workspace_events e where e.tenant_id=a.tenant_id order by e.sequence desc limit 1) last
 join reserve_internal.workspace_reviewers r on r.principal=session_user and r.person<>a.requested_by
 where not exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id
 where m.user_id=r.person and m.tenant_id=a.tenant_id and mr.role_id='10000000-0000-4000-8000-000000000001')
 and case r.duty when 'verify' then last.action in ('apply','resubmit') when 'review' then last.action in ('verify','resubmit','consume','activate','open','suspend','resume') when 'consume' then last.action='approve' else false end
 order by a.requested_at,a.tenant_id limit 100
$$;
revoke all on function reserve_internal.workspace_review_queue() from public,anon,authenticated,service_role;
grant execute on function reserve_internal.workspace_review_queue() to veni_mandate_verifier,veni_entitlement_reviewer,veni_entitlement_consumer;

-- Permit consumption, including the expiry bound, is associated with the actual
-- writing transaction. Earlier public and operator writers have no way to add it.
create table reserve_internal.workspace_consumptions (
 transaction_id xid8 not null, tenant uuid not null references reserve_internal.workspace_applications,
 actor uuid not null, intent uuid not null, expires_at timestamptz not null,
 primary key(transaction_id,tenant,intent)
);
alter table reserve_internal.workspace_consumptions enable row level security;
revoke all on reserve_internal.workspace_consumptions from public,anon,authenticated,service_role;
create trigger immutable_consumption before update or delete or truncate on reserve_internal.workspace_consumptions
 for each statement execute function reserve_internal.reject_mutation();
create function reserve_internal.enforce_workspace_appointment() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if exists(select from reserve_internal.workspace_applications where tenant_id=new.tenant_id)
 and not exists(select from reserve_internal.workspace_consumptions c where c.tenant=new.tenant_id
 and c.transaction_id=pg_current_xact_id() and c.actor=reserve_internal.authenticated_session_user() and c.expires_at>clock_timestamp())
 then raise insufficient_privilege using message='workspace_unavailable'; end if;
 return null;
end $$;
revoke all on function reserve_internal.enforce_workspace_appointment() from public,anon,authenticated,service_role;
create constraint trigger workspace_appointment after insert or update on reserve_internal.appointments deferrable initially deferred
 for each row execute function reserve_internal.enforce_workspace_appointment();

create function reserve_internal.operational_workspace(t uuid) returns boolean language plpgsql stable security definer set search_path='' as $$
begin
 if exists(select from reserve_internal.workspace_applications where tenant_id=t) and
 (reserve_internal.authenticated_session_user() is null or reserve_internal.current_membership_id(t) is null
 or not exists(select from reserve_internal.desk_installations where tenant=t and accepting) or reserve_internal.pilot_until(t) is null)
 then raise insufficient_privilege using message='workspace_unavailable'; end if;
 return true;
end $$;
revoke all on function reserve_internal.operational_workspace(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.operational_workspace(uuid) to authenticated;
-- Keep the installed permissions, argument defaults, volatility and isolation of
-- each PostgREST entry. Receipt-only and onboarding/configuration APIs retain
-- their respective current identity, fingerprint and ownership contracts.
do $guard$
declare f record; body text;
begin
 for f in select p.oid,p.prosrc,p.proname from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname='public' and p.proname=any(array[
 'reserve_read_appointment_occupancy','reserve_request_decision','reserve_today_agenda','reserve_calendar_page','reserve_appointment_detail','reserve_operator_appointment',
 'reserve_creation_choices','reserve_creation_day','reserve_creation_review','reserve_creation_customers','reserve_creation_requirements',
 'reserve_appointment_move_day','reserve_move_practitioners','reserve_named_move_day',
 'reserve_customer_profile','reserve_search_customer_profiles','reserve_review_contacts','reserve_correct_contacts',
 'reserve_review_registration','reserve_register_customer','reserve_request_queue','reserve_request_detail'])
 loop
   if f.prosrc !~* '^\s*select\s+reserve_internal\.' or f.prosrc ~* '\swhere\s' then raise exception 'Unexpected query contract: %',f.proname; end if;
   body:=rtrim(btrim(f.prosrc),';')||case when f.proname='reserve_request_decision'
     then ' where case when $7=''receipt'' then true else reserve_internal.operational_workspace($1) end'
     else ' where reserve_internal.operational_workspace($1)' end;
   execute replace(pg_get_functiondef(f.oid),'$function$'||f.prosrc||'$function$','$function$'||body||'$function$');
 end loop;
end $guard$;

create function reserve_internal.retire_commercial_generation() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 -- The v60 installation trigger rotates its UUID on update. A dispatcher
 -- already waiting for this desk must present the generation it first observed.
 update reserve_internal.desk_installations set accepting=accepting where tenant=new.tenant_id;
 delete from reserve_internal.desk_permits where tenant=new.tenant_id and commercial_generation is not null;
 return null;
end $$;
revoke all on function reserve_internal.retire_commercial_generation() from public,anon,authenticated,service_role;
create trigger retire_commercial_generation after update of generation on reserve_internal.workspace_applications
 for each row when (new.generation<>old.generation) execute function reserve_internal.retire_commercial_generation();

do $restore$ declare r record; begin
 for r in select * from pg_temp.m629_ddl_roles loop
   if r.rolname<>'reserve_dispatcher' and not r.had_create then
     execute format('revoke create on schema reserve_internal from %I',r.rolname);
   end if;
   if r.needs_membership and not r.had_own_grant then
     execute format('revoke %I from current_user granted by current_user',r.rolname);
   elsif r.needs_membership then
     execute format('grant %I to current_user with inherit %s granted by current_user',r.rolname,r.inherit_option::text);
     execute format('grant %I to current_user with set %s granted by current_user',r.rolname,r.set_option::text);
   end if;
 end loop;
end $restore$;
notify pgrst,'reload schema';
commit;
