-- Website adoption candidate. The instant of installation fixes the legacy cohort.
begin;
lock table reserve.tenants in share row exclusive mode;
create table reserve_internal.precommercial_businesses (
  tenant_id uuid primary key references reserve.tenants(id)
);
alter table reserve_internal.precommercial_businesses enable row level security;
revoke all on reserve_internal.precommercial_businesses from public, anon, authenticated, service_role;
insert into reserve_internal.precommercial_businesses(tenant_id)
 select t.id from reserve.tenants t where t.status='ACTIVE'
 and not exists(select from reserve_internal.workspace_applications a where a.tenant_id=t.id);
create trigger fixed_release_cohort before insert or update or delete or truncate
 on reserve_internal.precommercial_businesses for each statement execute function veni_billing.immutable_history();

create function reserve_internal.legacy_workspace(t uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select exists(select from reserve_internal.precommercial_businesses where tenant_id=t)
$$;
revoke all on function reserve_internal.legacy_workspace(uuid) from public,anon,authenticated,service_role;

-- The deferred check sees the activation receipt inserted after the tenant update
-- by workspace_setup in the same transaction. A draft needs neither a receipt nor a grant.
create function reserve_internal.release_activation() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if not reserve_internal.legacy_workspace(new.id) and (
    reserve_internal.pilot_until(new.id) is null or not exists (
      select from reserve_internal.workspace_events e where e.tenant_id=new.id
      and e.action='activate' and e.xmin=pg_current_xact_id()::xid))
 then raise insufficient_privilege using message='workspace_activation_required'; end if;
 return null;
end $$;
revoke all on function reserve_internal.release_activation() from public,anon,authenticated,service_role;
create constraint trigger release_activation_insert after insert on reserve.tenants
 deferrable initially deferred for each row when(new.status='ACTIVE')
 execute function reserve_internal.release_activation();
create constraint trigger release_activation_update after update on reserve.tenants
 deferrable initially deferred for each row when(new.status='ACTIVE' and old.status is distinct from new.status)
 execute function reserve_internal.release_activation();

create or replace function reserve_internal.operational_workspace(t uuid) returns boolean
language plpgsql stable security definer set search_path='' as $$
begin
 if reserve_internal.legacy_workspace(t) then return true; end if;
 if reserve_internal.authenticated_session_user() is null or reserve_internal.current_membership_id(t) is null
   or not exists(select from reserve_internal.workspace_applications a
     join reserve_internal.desk_installations i on i.tenant=a.tenant_id and i.accepting
     join reserve.tenants b on b.id=i.tenant and b.status='ACTIVE' where a.tenant_id=t)
   or reserve_internal.pilot_until(t) is null then
   raise insufficient_privilege using message='workspace_unavailable';
 end if;
 return true;
end $$;

-- Receipt paths return before the mutation guard. Check missing commercial rows at
-- both the permit and appointment boundaries so older operator writers also fail closed.
do $replace$
declare f regprocedure; original text; previous text; revised text;
begin
 for f,previous,revised in select * from (values
 ('reserve_internal.workspace_permit()'::regprocedure,
  'if not found then return new; end if;',
  'if not found then if reserve_internal.legacy_workspace(new.tenant) then return new; end if; raise insufficient_privilege using message=''workspace_unavailable''; end if;'),
 ('reserve_internal.workspace_write_guard(uuid,uuid,text)'::regprocedure,
  'if not found then return; end if;',
  'if not found then if reserve_internal.legacy_workspace(t) then return; end if; raise insufficient_privilege using message=''workspace_unavailable''; end if;'),
 ('reserve_internal.enforce_workspace_appointment()'::regprocedure,
  'if exists(select from reserve_internal.workspace_applications a where a.tenant_id=new.tenant_id and',
  'if not reserve_internal.legacy_workspace(new.tenant_id) and not exists(select from reserve_internal.workspace_applications a where a.tenant_id=new.tenant_id and not')
 ) as edits(f,previous,revised)
 loop
   original:=pg_get_functiondef(f);
   if array_length(string_to_array(original,previous),1)<>2 then raise exception 'Unrecognised source %',f; end if;
   execute replace(original,previous,revised);
 end loop;
end $replace$;

-- The currently qualified commercial offer is staff-only. Reject a new public
-- request before an identity challenge, a request, or an Appointment is created.
create function reserve_internal.staff_only_release() returns trigger
language plpgsql security definer set search_path='' as $$
begin
 if not reserve_internal.legacy_workspace(new.tenant_id) then
   raise insufficient_privilege using message='public_booking_unavailable';
 end if;
 return new;
end $$;
revoke all on function reserve_internal.staff_only_release() from public,anon,authenticated,service_role;
create trigger release_challenge before insert on reserve_internal.guest_challenges
 for each row execute function reserve_internal.staff_only_release();
create trigger release_intake before insert on reserve_internal.guest_operations
 for each row execute function reserve_internal.staff_only_release();
create trigger release_public_mode before insert on reserve_internal.booking_admission_changes
 for each row when (new.default_mode<>'STAFF_ONLY' or coalesce(new.service_mode,'STAFF_ONLY')<>'STAFF_ONLY')
 execute function reserve_internal.staff_only_release();
create trigger release_request before insert on reserve_internal.booking_requests
 for each row execute function reserve_internal.staff_only_release();

-- Additional operational PostgREST reads and the follow-up disposition were
-- introduced prior to commercial activation. Preserve their original checks.
do $wrappers$
declare n text; f regprocedure; src text; body text;
begin
 foreach n in array array['reserve_read_service_day','reserve_read_availability_day','reserve_read_no_preference_day',
  'reserve_review_booking','reserve_record_followup','reserve_review_impacts'] loop
   select p.oid::regprocedure,p.prosrc into strict f,src from pg_proc p
    where p.pronamespace='public'::regnamespace and p.proname=n;
   if src !~* '^\s*select\s+reserve_internal\.' or src ~* '\swhere\s' then raise exception 'Unrecognised entry %',f; end if;
   body:=rtrim(btrim(src),';')||' where reserve_internal.operational_workspace($1)';
   execute replace(pg_get_functiondef(f),'$function$'||src||'$function$','$function$'||body||'$function$');
 end loop;
end $wrappers$;

-- An appointment row maps an independently authenticated login to one Account person.
-- Lock the appointment while deciding. Withdrawal of the row and a new review serialize.
grant select on veni_entitlement.authority to postgres;
create function reserve_internal.current_officer() returns reserve_internal.workspace_reviewers
language plpgsql volatile security definer set search_path='' as $$
declare officer reserve_internal.workspace_reviewers; duty_group name;
begin
 select r.* into officer from reserve_internal.workspace_reviewers r join auth.users u on u.id=r.person
 where r.principal=session_user and u.deleted_at is null and not u.is_anonymous
 and (u.banned_until is null or u.banned_until<=clock_timestamp()) for share of r;
 duty_group:=case officer.duty when 'verify' then 'veni_mandate_verifier'
   when 'review' then 'veni_entitlement_reviewer' when 'consume' then 'veni_entitlement_consumer' end;
 if duty_group is null or not exists(select from pg_roles where rolname=session_user and rolcanlogin
     and not (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls)
     and (rolvaliduntil is null or rolvaliduntil>clock_timestamp()))
   or not pg_has_role(session_user,duty_group,'MEMBER')
   or pg_has_role(session_user,duty_group,'USAGE') or pg_has_role(session_user,duty_group,'SET') or
   exists(select from unnest(array['veni_mandate_verifier','veni_entitlement_reviewer','veni_entitlement_consumer']) g
          where g<>duty_group and pg_has_role(session_user,g,'MEMBER')) then raise insufficient_privilege; end if;
 if officer.duty in ('review','consume') and not exists (
   select from reserve_internal.workspace_release r join veni_entitlement.policy p on p.id=r.policy
   join veni_entitlement.authority a on a.book=p.book and a.principal=session_user
   where a.duty=officer.duty or (officer.duty='review' and a.duty='manage'))
 then raise insufficient_privilege; end if;
 return officer;
end $$;
revoke all on function reserve_internal.current_officer() from public,anon,authenticated,service_role;

alter table reserve_internal.workspace_events add column officer_person uuid, add column officer_duty text;
create function reserve_internal.attribute_officer() returns trigger language plpgsql security definer set search_path='' as $$
declare officer reserve_internal.workspace_reviewers;
begin
 officer:=reserve_internal.current_officer();
 if new.actor<>officer.principal then raise insufficient_privilege; end if;
 new.officer_person:=officer.person; new.officer_duty:=officer.duty;
 return new;
end $$;
revoke all on function reserve_internal.attribute_officer() from public,anon,authenticated,service_role;
create trigger named_officer before insert on reserve_internal.workspace_events for each row
 when(new.action in ('verify','reject','approve','decline','consume','suspend','resume','revoke'))
 execute function reserve_internal.attribute_officer();

-- A withdrawn or suspended grant still belongs to its original application.
-- Only terminal revocation permits independent replacement review.
create function reserve_internal.workspace_can_review(t uuid) returns boolean
language sql stable security definer set search_path='' as $$
 select not exists (
   select from veni_entitlement.entitlement_grant g
   join reserve_internal.workspace_release r on g.policy=r.policy
   where (g.scope).reserve_business=t and g.instruction is not null
     and not exists(select from veni_entitlement.lifecycle l where l.grant_id=g.id and l.action='revoke'))
$$;
revoke all on function reserve_internal.workspace_can_review(uuid) from public,anon,authenticated,service_role;

do $officers$
declare f regprocedure; original text; marker text;
begin
 f:='reserve_internal.workspace_review(uuid,text,uuid,text)'::regprocedure;
 marker:='select * into appointee from reserve_internal.workspace_reviewers where principal=session_user;';
 original:=pg_get_functiondef(f);
 if array_length(string_to_array(original,marker),1)<>2 then raise exception 'Unrecognised review contract'; end if;
 original:=replace(original,'VR-M629-SYNTH-001 independent','Reserve workspace independent');
 original:=replace(original,marker,'appointee:=reserve_internal.current_officer();');
 -- Keep existing successful object receipts. Negative decisions have their
 -- own immutable evidence key, including historic decisions with a null result.
 original:=replace(original,'return prior.result;', 'return coalesce(prior.result,prior.evidence);');
 original:=replace(original,'insert into reserve_internal.workspace_events(',
  'if step in (''reject'',''decline'') then outcome:=reference; end if;
   if outcome is null then raise exception ''Missing decision receipt''; end if;
   insert into reserve_internal.workspace_events(');
 original:=replace(original,'select action into last_step',
  'if step in (''verify'',''reject'',''approve'',''decline'',''consume'')
     and not reserve_internal.workspace_can_review(target) then raise insufficient_privilege; end if;
   select action into last_step');
 execute replace(original,'''withdraw'',''resubmit''','''withdraw'',''resubmit'',''return''');
 f:='reserve_internal.workspace_review_queue()'::regprocedure;
 marker:='join reserve_internal.workspace_reviewers r on r.principal=session_user';
 original:=pg_get_functiondef(f);
 if array_length(string_to_array(original,marker),1)<>2 then raise exception 'Unrecognised queue contract'; end if;
 original:=replace(original,'and case r.duty',
   'and (last.action not in (''apply'',''resubmit'',''verify'',''approve'') or reserve_internal.workspace_can_review(a.tenant_id))
    and case r.duty');
 execute replace(replace(original,' STABLE',' VOLATILE'),marker,
   'join reserve_internal.current_officer() r on r.principal=session_user');
end $officers$;
-- VR-M630-OFFER-001 is an opt-in rehearsal policy. No release places are
-- enabled by installation. Website/Commercial must choose a release policy.
create table reserve_internal.workspace_trial_offer (
  policy uuid primary key references veni_entitlement.policy,
  decision text not null check(decision='VR-M630-OFFER-001'),
  serial bigint not null default 0
);
create table reserve_internal.workspace_places (
  grant_id uuid primary key references veni_entitlement.entitlement_grant,
  tenant uuid not null references reserve_internal.workspace_applications,
  organisation uuid not null,
  activated_at timestamptz not null,
  expires_at timestamptz not null check(expires_at>activated_at),
  released_at timestamptz, reason text check(reason in ('expiry','revoke','withdraw')),
  check ((released_at is null)=(reason is null))
);
create unique index workspace_one_current_place on reserve_internal.workspace_places(tenant) where released_at is null;
create index workspace_due_places on reserve_internal.workspace_places(expires_at) where released_at is null;
alter table reserve_internal.workspace_places enable row level security;
alter table reserve_internal.workspace_trial_offer enable row level security;
revoke all on reserve_internal.workspace_places,reserve_internal.workspace_trial_offer from public,anon,authenticated,service_role;

create function reserve_internal.release_place(t uuid, why text) returns void
language plpgsql security definer set search_path='' as $$
begin
 -- Match the writer's application fence. Its receipt either committed first
 -- or the subsequent writer observes the new generation and fails.
 perform 1 from reserve_internal.workspace_applications where tenant_id=t for update;
 update reserve_internal.workspace_places set released_at=clock_timestamp(),reason=why
 where tenant=t and released_at is null;
 if found then
   update reserve_internal.desk_installations set accepting=false where tenant=t;
   update reserve_internal.workspace_applications set generation=generation+1 where tenant_id=t;
 end if;
end $$;
revoke all on function reserve_internal.release_place(uuid,text) from public,anon,authenticated,service_role;

create function reserve_internal.reconcile_expired_places() returns void
language plpgsql security definer set search_path='' as $$
declare p record;
begin
 for p in select tenant,grant_id from reserve_internal.workspace_places where released_at is null
   and expires_at<=clock_timestamp() order by tenant loop
   perform 1 from reserve_internal.workspace_applications where tenant_id=p.tenant for update;
   if exists(select from reserve_internal.workspace_places where grant_id=p.grant_id and released_at is null) then
     perform reserve_internal.release_place(p.tenant,'expiry');
   end if;
 end loop;
end $$;
revoke all on function reserve_internal.reconcile_expired_places() from public,anon,authenticated,service_role;

-- pilot_until authenticates the canonical grant and its entire current scope.
-- Attribute that positive decision to a specific grant only when exactly one
-- live candidate matches the configured policy. Count before joining the
-- Reserve receipt so a second canonical grant cannot be hidden by that join.
create function reserve_internal.release_grant(t uuid) returns uuid language sql stable security definer set search_path='' as $$
 select g from (
  select eg.id as g,count(*) over() as candidates
  from veni_entitlement.entitlement_grant eg join reserve_internal.workspace_release r on eg.policy=r.policy
  join veni_account_entitlements.reserve_businesses ab on ab.business_id=t and ab.organization_id=(eg.scope).organisation
  where (eg.scope).reserve_business=t and eg.instruction is not null and eg.purchase is null
    and coalesce((select action from veni_entitlement.lifecycle where grant_id=eg.id order by revision desc limit 1),'resume')='resume'
 ) eligible where candidates=1 and reserve_internal.pilot_until(t) is not null
 and exists(select from reserve_internal.workspace_events e where e.tenant_id=t and e.action='consume' and e.result=eligible.g)
$$;
revoke all on function reserve_internal.release_grant(uuid) from public,anon,authenticated,service_role;

create function reserve_internal.reserve_place(t uuid) returns void language plpgsql security definer set search_path='' as $$
declare g uuid; org uuid; cap integer; deadline timestamptz; started timestamptz; trial_end timestamptz; previous reserve_internal.workspace_places;
begin
 deadline:=reserve_internal.pilot_until(t);
 if deadline is null then raise insufficient_privilege; end if;
 select e.result, ab.organization_id, r.max_open into strict g,org,cap
 from reserve_internal.workspace_events e join veni_entitlement.entitlement_grant eg on eg.id=e.result
 join reserve_internal.workspace_release r on r.policy=eg.policy
 join veni_account_entitlements.reserve_businesses ab on ab.business_id=e.tenant_id and ab.organization_id=(eg.scope).organisation
 where e.action='consume' and e.tenant_id=t and eg.id=reserve_internal.release_grant(t) order by e.sequence desc limit 1;
 if not exists(select from reserve_internal.workspace_trial_offer o join reserve_internal.workspace_release r using(policy))
 then raise insufficient_privilege; end if;
 if exists(select from reserve_internal.workspace_places where grant_id=g and released_at is null and expires_at>clock_timestamp()) then return; end if;
 -- A real tuple write prevents two SERIALIZABLE snapshots taking the last place.
 update reserve_internal.workspace_trial_offer o set serial=serial+1 from reserve_internal.workspace_release r where o.policy=r.policy;
 if not found then raise insufficient_privilege; end if;
 perform reserve_internal.reconcile_expired_places();
 select * into previous from reserve_internal.workspace_places where grant_id=g;
 if found and (previous.reason is distinct from 'withdraw' or previous.expires_at<=clock_timestamp()) then raise insufficient_privilege; end if;
 if not exists(select from reserve_internal.workspace_places where organisation=org and released_at is null) and
    (select count(distinct organisation) from reserve_internal.workspace_places where released_at is null)>=cap
 then raise exception using errcode='PT409',message='release_capacity'; end if;
 started:=clock_timestamp();
 if previous.grant_id is not null then
   update reserve_internal.workspace_places set released_at=null,reason=null where grant_id=g;
 else
   select least((select min(expires_at) from reserve_internal.workspace_places where tenant=t),
     least(started,(select min(at) from reserve_internal.workspace_events where tenant_id=t and action='activate'),
     (select min(activated_at) from reserve_internal.workspace_places where tenant=t))+interval '336 hours') into trial_end;
   if trial_end<=started then raise insufficient_privilege using message='trial_expired'; end if;
   insert into reserve_internal.workspace_places(grant_id,tenant,organisation,activated_at,expires_at)
   values(g,t,org,started,least(deadline,trial_end));
 end if;
end $$;
revoke all on function reserve_internal.reserve_place(uuid) from public,anon,authenticated,service_role;

create function reserve_internal.place_until(t uuid) returns timestamptz language sql stable security definer set search_path='' as $$
 select least(p.expires_at,grant_end) from reserve_internal.workspace_places p,
 lateral (select reserve_internal.pilot_until(t) as grant_end) live
 where exists(select from reserve_internal.workspace_trial_offer o join reserve_internal.workspace_release r using(policy))
 and p.tenant=t and p.grant_id=reserve_internal.release_grant(t) and p.released_at is null and p.expires_at>clock_timestamp() and grant_end is not null
$$;
revoke all on function reserve_internal.place_until(uuid) from public,anon,authenticated,service_role;

-- Close any prior disposable-style installation until its scoped grant and
-- original activation date have been reconciled under the selected offer.
update reserve_internal.desk_installations i set accepting=false where i.accepting
 and exists(select from reserve_internal.workspace_applications a where a.tenant_id=i.tenant);
create trigger workspace_offer_withdrawn after delete or truncate on reserve_internal.workspace_trial_offer
 for each statement execute function reserve_internal.invalidate_workspace();
create trigger workspace_offer_replaced after update of policy,decision on reserve_internal.workspace_trial_offer
 for each statement execute function reserve_internal.invalidate_workspace();

create function reserve_internal.on_commercial_closure() returns trigger language plpgsql security definer set search_path='' as $$
declare t uuid;
begin
 if tg_table_schema='veni_entitlement' then
   select tenant into t from reserve_internal.workspace_places where grant_id=new.grant_id and released_at is null;
   if found then perform reserve_internal.release_place(t,'revoke'); end if;
 else perform reserve_internal.release_place(new.tenant_id,'withdraw');
 end if;
 return null;
end $$;
revoke all on function reserve_internal.on_commercial_closure() from public,anon,authenticated,service_role;
create trigger workspace_terminal_revoke after insert on veni_entitlement.lifecycle
 for each row when (new.action='revoke') execute function reserve_internal.on_commercial_closure();
create trigger workspace_owner_closure after insert on reserve_internal.workspace_events
 for each row when(new.action='withdraw') execute function reserve_internal.on_commercial_closure();

-- Commercial's canonical mutex precedes the application fence on paths that
-- will enter the READ COMMITTED decision/management functions. SERIALIZABLE
-- booking writers take only their tenant fence and never enter lock_book.
grant execute on function veni_finance.lock_book(uuid) to postgres;
create function reserve_internal.lock_workspace_book() returns void
language plpgsql security definer set search_path='' as $$
declare b uuid;
begin
 select p.book into b from reserve_internal.workspace_release r join veni_entitlement.policy p on p.id=r.policy;
 if found then perform veni_finance.lock_book(b); end if;
end $$;
revoke all on function reserve_internal.lock_workspace_book() from public,anon,authenticated,service_role;

create or replace function reserve_internal.workspace_status(t uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid:=reserve_internal.authenticated_session_user(); a reserve_internal.workspace_applications; e text;
 current_grant uuid; canonical_state text; withdrawn boolean; deadline timestamptz;
 approved boolean; seats jsonb; orgs jsonb; opened boolean; tenant_state text;
begin
 if reserve_internal.onboarding_owner(t) is not true then raise insufficient_privilege; end if;
 select * into a from reserve_internal.workspace_applications where tenant_id=t;
 select status into strict tenant_state from reserve.tenants where id=t;
 select action into e from reserve_internal.workspace_events where tenant_id=t order by sequence desc limit 1;
 select result into current_grant from reserve_internal.workspace_events
   where tenant_id=t and action='consume' order by sequence desc limit 1;
 select action into canonical_state from veni_entitlement.lifecycle
   where grant_id=current_grant order by revision desc limit 1;
 select action='withdraw' into withdrawn from reserve_internal.workspace_events
   where tenant_id=t and action in ('withdraw','resubmit','return') order by sequence desc limit 1;
 select min(expires_at) into deadline from reserve_internal.workspace_places where tenant=t;
 approved:=reserve_internal.release_grant(t) is not null;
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
 'trial_expires_at',deadline,
 'business_timezone',(select timezone from reserve_internal.tenant_business_settings where tenant_id=t),
 'phase',case
   when a.tenant_id is null then 'draft'
   when deadline<=clock_timestamp() or not exists(select from reserve_internal.workspace_release rel
     join veni_entitlement.policy p on p.id=rel.policy and p.validity @> clock_timestamp()) then 'offer_unavailable'
   when canonical_state='suspend' then 'suspended'
   when canonical_state='revoke' and (withdrawn or e not in ('resubmit','verify','approve','reject','decline')) then 'revoked'
   when withdrawn and current_grant is null then 'withdrawn'
   when withdrawn and not approved then 'ineligible'
   when withdrawn and tenant_state='SETUP' then 'paused_setup'
   when withdrawn then 'closed'
   when e in ('reject','decline') then 'declined'
   when not exists(select from veni_billing.environment env join reserve_internal.workspace_events v
     on v.result=env.id and v.binding_verification=env.verification
     where env.reserve_business=t and env.active and v.tenant_id=t and v.action='verify') then 'verification'
   when e='approve' then 'consumption'
   when canonical_state='revoke' then 'review'
   when not approved and current_grant is not null then 'ineligible'
   when not approved then 'review'
   when tenant_state='SETUP' then 'eligible'
   when opened then 'open' else 'configuration' end);
end $$;

do $admission$
declare f regprocedure; def text; previous text; replacement text;
begin
 for f,previous,replacement in select * from (values
 ('reserve_internal.workspace_review(uuid,text,uuid,text)'::regprocedure,'select * into a from reserve_internal.workspace_applications',
  'perform reserve_internal.lock_workspace_book(); select * into a from reserve_internal.workspace_applications'),
 ('reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid)'::regprocedure,'perform pg_advisory_xact_lock(',
  'if action in (''open'',''resubmit'',''return'') then perform reserve_internal.lock_workspace_book(); end if; perform pg_advisory_xact_lock('),
 ('reserve_internal.workspace_permit()'::regprocedure,'select a.generation into new.commercial_generation',
  'if not reserve_internal.legacy_workspace(new.tenant) then perform reserve_internal.lock_workspace_book(); end if; select a.generation into new.commercial_generation'),
 ('reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid)'::regprocedure,'update reserve.tenants set status=',
  'perform reserve_internal.reserve_place(target); update reserve.tenants set status='),
 ('reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid)'::regprocedure,'select max_open into strict room',
  'perform reserve_internal.reserve_place(target); select max_open into strict room'),
 ('reserve_internal.workspace_permit()'::regprocedure,'reserve_internal.pilot_until(new.tenant)','reserve_internal.place_until(new.tenant)'),
 ('reserve_internal.workspace_write_guard(uuid,uuid,text)'::regprocedure,'reserve_internal.pilot_until(t)','reserve_internal.place_until(t)'),
 ('reserve_internal.operational_workspace(uuid)'::regprocedure,'reserve_internal.pilot_until(t)','reserve_internal.place_until(t)'),
 ('reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid)'::regprocedure,
  'action not in (''apply'',''activate'',''open'',''withdraw'',''resubmit'')',
  'action not in (''apply'',''activate'',''open'',''withdraw'',''resubmit'',''return'')'),
 ('reserve_internal.workspace_setup(uuid,text,text,uuid,uuid,uuid,uuid)'::regprocedure,
  'elsif phase not in (''declined'',''withdrawn'') or exists(select from reserve_internal.workspace_events ev where ev.tenant_id=target and ev.action=''revoke'')',
  'elsif action=''return'' then
     if phase=''closed'' then
       if reserve_internal.commercial_decision(target) is not true then raise insufficient_privilege; end if;
       perform reserve_internal.reserve_place(target);
     elsif phase<>''paused_setup'' then raise insufficient_privilege;
     end if;
   elsif phase not in (''declined'',''withdrawn'',''revoked'') or not reserve_internal.workspace_can_review(target)')
 ) as changes(f,previous,replacement) loop
   def:=pg_get_functiondef(f);
   if array_length(string_to_array(def,previous),1)<>2 then raise exception 'Unexpected release contract %',f; end if;
   execute replace(def,previous,replacement);
 end loop;
end $admission$;
-- Customer and reception-request changes do not all touch an Appointment.
-- Serialize those operational writes with the same entitlement withdrawal
-- fence, preserving the separate manager configuration and receipt paths.
alter table reserve_internal.workspace_applications add column operational_write_until timestamptz;
create function reserve_internal.release_operational_write(t uuid) returns boolean
language plpgsql volatile security definer set search_path='' as $$
declare deadline timestamptz;
begin
 if reserve_internal.legacy_workspace(t) then return true; end if;
 perform 1 from reserve_internal.workspace_applications where tenant_id=t for update;
 perform reserve_internal.operational_workspace(t);
 deadline:=reserve_internal.place_until(t);
 if deadline is null then raise insufficient_privilege; end if;
 update reserve_internal.workspace_applications set operational_write_until=deadline where tenant_id=t;
 return true;
end $$;
revoke all on function reserve_internal.release_operational_write(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.release_operational_write(uuid) to authenticated;
create function reserve_internal.check_operational_deadline() returns trigger language plpgsql set search_path='' as $$
begin
 if new.operational_write_until<=clock_timestamp() then raise insufficient_privilege using message='workspace_expired'; end if;
 return null;
end $$;
revoke all on function reserve_internal.check_operational_deadline() from public,anon,authenticated,service_role;
create constraint trigger release_write_deadline after update of operational_write_until on reserve_internal.workspace_applications
 deferrable initially deferred for each row execute function reserve_internal.check_operational_deadline();
do $writes$
declare entry text; f regprocedure; def text;
begin
 foreach entry in array array['reserve_correct_contacts','reserve_register_customer','reserve_record_followup','reserve_request_decision'] loop
   select p.oid::regprocedure into strict f from pg_proc p where p.pronamespace='public'::regnamespace and p.proname=entry;
   def:=pg_get_functiondef(f);
   if array_length(string_to_array(def,'reserve_internal.operational_workspace($1)'),1)<>2 then raise exception 'Unexpected writer %',f; end if;
   execute replace(def,'reserve_internal.operational_workspace($1)','reserve_internal.release_operational_write($1)');
 end loop;
end $writes$;
notify pgrst,'reload schema';
commit;
