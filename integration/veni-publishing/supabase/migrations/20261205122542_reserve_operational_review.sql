-- Website forward candidate following reviewed v55. All grants below are local rehearsal candidates.
begin;
create role reserve_impact_reader nologin noinherit nobypassrls;
grant reserve_impact_reader,reserve_team_executor,reserve_schedule_executor to postgres;
grant usage on schema reserve,reserve_internal to reserve_impact_reader;
grant create on schema reserve_internal to reserve_impact_reader,reserve_team_executor;
grant execute on function reserve_internal.schedule_actor(),reserve_internal.has_capability(uuid,text),
  reserve_internal.tenant_access_enabled(uuid),reserve_internal.read_availability_day(uuid,uuid,uuid,date),
  reserve_internal.read_practitioner_schedule(uuid,uuid,date),reserve_internal.booking_minute_reason(jsonb,bigint,integer),
  reserve_internal.unique_booking_instant(timestamp,text),reserve_internal.wall_instants(timestamp,text) to reserve_impact_reader;

create function reserve_internal.impact_access(t uuid) returns boolean
language sql stable security invoker set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and reserve_internal.tenant_access_enabled(t)
 and reserve_internal.has_capability(t,'tenant.read') and reserve_internal.has_capability(t,'appointments.read_all')
 and (reserve_internal.has_capability(t,'availability.read_all') or reserve_internal.has_capability(t,'availability.manage_all'))
 and exists(select from reserve.tenants where id=t and status='ACTIVE')
$$;
revoke all on function reserve_internal.impact_access(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.impact_access(uuid) to reserve_impact_reader;
grant select(id,status) on reserve.tenants to reserve_impact_reader;
create policy impact_active on reserve.tenants for select to reserve_impact_reader using(status='ACTIVE');
grant select(id,tenant_id,start_ms,status,staff_id,location_id,staff_name,location_name,service_name,revision,occupied,
 duration_minutes,buffer_before_minutes,buffer_after_minutes) on reserve_internal.appointments to reserve_impact_reader;
create policy impact_visits on reserve_internal.appointments for select to reserve_impact_reader using(reserve_internal.impact_access(tenant_id));

create table reserve_internal.appointment_followups (
 tenant_id uuid not null, appointment_id uuid not null, version integer not null check(version>0),
 appointment_revision integer not null, basis text not null, disposition text not null check(disposition in ('needs_contact','contacted','awaiting_reply')),
 actor uuid not null, operation uuid not null, recorded_at timestamptz not null default statement_timestamp(),
 primary key(tenant_id,appointment_id,version),unique(tenant_id,actor,operation),
 foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id),
 foreign key(tenant_id,actor) references reserve.memberships(tenant_id,user_id)
);
alter table reserve_internal.appointment_followups enable row level security;
revoke all on reserve_internal.appointment_followups from public,anon,authenticated,service_role;
create trigger immutable_followup before update or delete or truncate on reserve_internal.appointment_followups
 for each statement execute function reserve_internal.reject_mutation();
grant select,insert on reserve_internal.appointment_followups to reserve_impact_reader;
create policy impact_history on reserve_internal.appointment_followups for select to reserve_impact_reader using(reserve_internal.impact_access(tenant_id));
create policy impact_contact on reserve_internal.appointment_followups for insert to reserve_impact_reader
 with check(actor=reserve_internal.schedule_actor() and reserve_internal.impact_access(tenant_id) and reserve_internal.has_capability(tenant_id,'appointments.update_all'));

-- Re-evaluate the occupied range under today's working week, extras and exclusions.
-- Use the booked duration and buffers. A change to booking notice or sales grid does not invalidate a visit.
create function reserve_internal.visit_impact(t uuid, visit uuid) returns jsonb
language plpgsql stable security invoker set search_path='' as $$
declare a record; d jsonb; zone text; reason text; hist record; basis text;
begin
 select id,staff_id,location_id,start_ms,occupied,status,revision,duration_minutes,buffer_before_minutes,buffer_after_minutes,
 staff_name,location_name,service_name into strict a from reserve_internal.appointments where tenant_id=t and id=visit;
 if a.status in ('SCHEDULED','CHECKED_IN','IN_PROGRESS') and upper(a.occupied)>extract(epoch from statement_timestamp())*1000 then
  begin
   zone:=reserve_internal.read_practitioner_schedule(t,a.staff_id,null)->>'timezone';
   d:=reserve_internal.read_availability_day(t,a.staff_id,a.location_id,(to_timestamp(a.start_ms/1000.0) at time zone zone)::date);
   if exists(select from jsonb_array_elements(d->'exclusions') e
      where (e->>'start')::numeric<upper(a.occupied) and lower(a.occupied)<(e->>'end')::numeric) then reason:='absence_or_closure';
   elsif reserve_internal.booking_minute_reason(d||jsonb_build_object('eligible',true,'duration_minutes',a.duration_minutes,
     'buffer_before_minutes',a.buffer_before_minutes,'buffer_after_minutes',a.buffer_after_minutes,
     'booking_window',jsonb_build_object('earliest',a.start_ms,'latest',a.start_ms)),a.start_ms,1) is not null then reason:='working_hours'; end if;
  exception when insufficient_privilege then reason:='schedule_unavailable';
  end;
 end if;
 select * into hist from reserve_internal.appointment_followups where tenant_id=t and appointment_id=a.id order by version desc limit 1;
 if reason is null and hist.version is null then return null; end if;
 basis:=md5(jsonb_build_array(a.revision,reason,d->'revision',d->'periods',d->'extra_periods',d->'exclusions')::text);
 return jsonb_build_object('id',a.id,'start',a.start_ms,'staff',a.staff_name,'location',a.location_name,'service',a.service_name,
 'status',a.status,'revision',a.revision,'reason',coalesce(reason,'resolved'),'basis',basis,'version',coalesce(hist.version,0),
 'disposition',case when hist.basis=basis then hist.disposition end);
end $$;
revoke all on function reserve_internal.visit_impact(uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.visit_impact(uuid,uuid) to reserve_impact_reader;

create function reserve_internal.review_impacts(target uuid, after_start bigint, after_id uuid, followups boolean) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare result jsonb;
begin
 if not coalesce(reserve_internal.impact_access(target),false) then raise insufficient_privilege; end if;
 if (after_start is null)<>(after_id is null) or followups is null then raise invalid_parameter_value; end if;
 with batch as materialized (
   select a.id,a.start_ms from reserve_internal.appointments a where a.tenant_id=target
    and (after_id is null or (a.start_ms,a.id)>(after_start,after_id))
    and case when followups then exists(select from reserve_internal.appointment_followups f where f.tenant_id=target and f.appointment_id=a.id)
    else a.status in ('SCHEDULED','CHECKED_IN','IN_PROGRESS') and upper(a.occupied)>extract(epoch from statement_timestamp())*1000 end
   order by a.start_ms,a.id limit 4
 ), page as materialized(select * from batch order by start_ms,id limit 3),
 checked as materialized(select *,reserve_internal.visit_impact(target,id) as item from page)
 select jsonb_build_object('items',coalesce(jsonb_agg(item order by start_ms,id) filter(where item is not null),'[]'),
 'next',case when (select count(*) from batch)>3 then (select jsonb_build_object('start',start_ms,'id',id) from page order by start_ms desc,id desc limit 1) end) into result from checked;
 return result;
end $$;

create function reserve_internal.record_followup(target uuid, visit uuid, expected integer, basis text, disposition text, operation uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare current_row jsonb; prior reserve_internal.appointment_followups; actor_id uuid:=reserve_internal.schedule_actor();
begin
 if not coalesce(reserve_internal.impact_access(target) and reserve_internal.has_capability(target,'appointments.update_all'),false) then raise insufficient_privilege; end if;
 if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
 if num_nonnulls(visit,expected,basis,disposition,operation)<>5 or disposition not in ('needs_contact','awaiting_reply','contacted') then raise invalid_parameter_value; end if;
 select * into prior from reserve_internal.appointment_followups f where f.tenant_id=target and f.actor=actor_id and f.operation=record_followup.operation;
 if found then
  if prior.appointment_id<>visit or prior.version<>expected+1 or prior.basis<>basis or prior.disposition<>disposition then raise exception using errcode='PT409',message='key_conflict'; end if;
  return jsonb_build_object('version',prior.version);
 end if;
 if not exists(select from reserve_internal.appointments where tenant_id=target and id=visit) then raise insufficient_privilege; end if;
 current_row:=reserve_internal.visit_impact(target,visit);
 if current_row is null or current_row->>'reason'='resolved' or current_row->>'basis' is distinct from basis or (current_row->>'version')::int<>expected then raise exception using errcode='PT409',message='impact_changed'; end if;
 insert into reserve_internal.appointment_followups(tenant_id,appointment_id,version,appointment_revision,basis,disposition,actor,operation)
 values(target,visit,expected+1,(current_row->>'revision')::int,basis,disposition,actor_id,operation);
 return jsonb_build_object('version',expected+1);
exception when unique_violation then raise exception using errcode='PT409',message='review_again';
end $$;
alter function reserve_internal.review_impacts(uuid,bigint,uuid,boolean) owner to reserve_impact_reader;
alter function reserve_internal.record_followup(uuid,uuid,integer,text,text,uuid) owner to reserve_impact_reader;
create function public.reserve_review_impacts(target uuid,after_start bigint,after_id uuid,followups boolean) returns jsonb
language sql stable security invoker set search_path='' as $$select reserve_internal.review_impacts($1,$2,$3,$4)$$;
create function public.reserve_record_followup(target uuid,visit uuid,expected integer,basis text,disposition text,operation uuid) returns jsonb
language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$select reserve_internal.record_followup($1,$2,$3,$4,$5,$6)$$;
revoke all on function public.reserve_review_impacts(uuid,bigint,uuid,boolean),public.reserve_record_followup(uuid,uuid,integer,text,text,uuid),
 reserve_internal.review_impacts(uuid,bigint,uuid,boolean),reserve_internal.record_followup(uuid,uuid,integer,text,text,uuid) from public,anon,authenticated,service_role;
grant execute on function public.reserve_review_impacts(uuid,bigint,uuid,boolean),public.reserve_record_followup(uuid,uuid,integer,text,text,uuid),
 reserve_internal.review_impacts(uuid,bigint,uuid,boolean),reserve_internal.record_followup(uuid,uuid,integer,text,text,uuid) to authenticated;
-- A role correction first withdraws the old access and all verified Staff links.
-- A fresh, identity-bound invitation must then be accepted in a live central Account session.
grant select(tenant_id,target_id,action,occurred_at) on reserve.audit_events to reserve_team_executor;
create policy team_reinstatement_history on reserve.audit_events for select to reserve_team_executor using(
 action='membership.revoked' and exists(select from reserve.memberships m
 where m.tenant_id=audit_events.tenant_id and m.id=audit_events.target_id and m.user_id=reserve_internal.schedule_actor()));
grant select(role_id,permission_code) on reserve.role_permissions to reserve_team_executor;
create policy team_issuer_permissions on reserve.role_permissions for select to reserve_team_executor
 using(permission_code in ('tenant.read','members.read','members.manage','members.invite'));
grant delete on reserve.membership_roles to reserve_team_executor;
create policy team_reassign on reserve.membership_roles for delete to reserve_team_executor using(
 role_id in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004')
 and exists(select from reserve.memberships m where m.id=membership_id and m.status='REVOKED' and m.user_id=reserve_internal.schedule_actor()));
create policy team_reactivate on reserve.memberships for update to reserve_team_executor
 using(status='REVOKED' and user_id=reserve_internal.schedule_actor()) with check(status='ACTIVE' and user_id=reserve_internal.schedule_actor());

create or replace function reserve_internal.practice_team(target uuid, action text, member uuid, email text, role_code text, code text, request_key uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); acting uuid; inv reserve_internal.invitations; rid uuid; mid uuid; verifier bytea; recipient uuid; old_role uuid;
begin
 if actor is null then raise insufficient_privilege; end if;
 if action='accept' then
  if code is null or code !~ '^[a-f0-9]{64}$' then raise insufficient_privilege; end if;
  select * into inv from reserve_internal.invitations i where i.token_verifier=extensions.digest(code,'sha256') for update;
  if not found or inv.target_email is distinct from reserve_internal.team_account_email() or inv.revoked_at is not null then raise insufficient_privilege; end if;
  if inv.accepted_at is not null then
   if inv.accepted_user_id<>actor or reserve_internal.current_membership_id(inv.tenant_id) is distinct from inv.accepted_membership_id then raise insufficient_privilege; end if;
   return jsonb_build_object('tenant_id',inv.tenant_id);
  end if;
  if inv.expires_at<=clock_timestamp() or not exists(select from reserve.tenants where id=inv.tenant_id and status='ACTIVE')
   or not exists(select from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id join reserve.roles r on r.id=mr.role_id
    where m.id=inv.inviter_membership_id and m.tenant_id=inv.tenant_id and m.status='ACTIVE' and r.kind='SYSTEM' and r.code in ('owner','admin')
    and 4=(select count(distinct rp.permission_code) from reserve.role_permissions rp
      where rp.role_id=r.id and rp.permission_code in ('tenant.read','members.read','members.manage','members.invite')))
   then raise insufficient_privilege; end if;
  select ir.role_id into strict rid from reserve_internal.invitation_roles ir where ir.invitation_id=inv.id;
  if rid not in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004') then raise insufficient_privilege; end if;
  if inv.target_user_id is null then
   if exists(select from reserve.memberships where tenant_id=inv.tenant_id and user_id=actor) then raise insufficient_privilege; end if;
  insert into reserve.users(id) values(actor) on conflict do nothing;
  insert into reserve.memberships(tenant_id,user_id,status) values(inv.tenant_id,actor,'ACTIVE') returning id into mid;
  insert into reserve.membership_roles(membership_id,role_id) values(mid,rid);
  else
   if actor<>inv.target_user_id or actor=inv.inviter_user_id then raise insufficient_privilege; end if;
   select id into mid from reserve.memberships where tenant_id=inv.tenant_id and user_id=actor and status='REVOKED' for update;
   if mid is null or inv.request_fingerprint<>extensions.digest(jsonb_build_array('reinstate',mid,inv.tenant_id,inv.target_email,rid)::text,'sha256')
    or not exists(select from reserve.audit_events a where a.tenant_id=inv.tenant_id and a.target_id=mid and a.action='membership.revoked'
       having max(a.occurred_at)<inv.created_at) then raise insufficient_privilege; end if;
   select role_id into strict old_role from reserve.membership_roles where membership_id=mid;
   if old_role not in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004') then raise insufficient_privilege; end if;
   if old_role<>rid then
    delete from reserve.membership_roles where membership_id=mid and role_id=old_role;
    if not found then raise insufficient_privilege; end if;
    insert into reserve.membership_roles(membership_id,role_id) values(mid,rid);
   end if;
   update reserve.memberships set status='ACTIVE' where id=mid and user_id=actor and status='REVOKED';
   if not found then raise insufficient_privilege; end if;
   if old_role<>rid then
    insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id,metadata)
     values(inv.tenant_id,'role.removed','USER',actor,mid,'membership',mid,inv.request_key,jsonb_build_object('role_id',old_role));
   end if;
  end if;
  update reserve_internal.invitations set accepted_at=clock_timestamp(),accepted_user_id=actor,accepted_membership_id=mid where id=inv.id;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(inv.tenant_id,'invitation.accepted','USER',actor,mid,'invitation',inv.id,inv.request_key),
   (inv.tenant_id,'membership.activated','USER',actor,mid,'membership',mid,inv.request_key),
   (inv.tenant_id,'role.assigned','USER',actor,mid,'membership',mid,inv.request_key);
  set constraints all immediate;
  return jsonb_build_object('tenant_id',inv.tenant_id);
 end if;
 if reserve_internal.team_manager(target) is not true then raise insufficient_privilege; end if;
 acting:=reserve_internal.current_membership_id(target);
 if action='list' then
  return jsonb_build_object('members',(select coalesce(jsonb_agg(jsonb_build_object('member',m.id,'user',m.user_id,'status',m.status,'role',r.code,
   'email',(select i.target_email from reserve_internal.invitations i where i.accepted_membership_id=m.id limit 1)) order by r.code,m.id),'[]')
   from reserve.memberships m join reserve.membership_roles mr on mr.membership_id=m.id join reserve.roles r on r.id=mr.role_id
   where m.tenant_id=target and r.kind='SYSTEM'),
   'pending',(select coalesce(jsonb_agg(jsonb_build_object('id',id,'email',target_email,'expires',expires_at) order by created_at),'[]')
    from reserve_internal.invitations where tenant_id=target and accepted_at is null and revoked_at is null));
 end if;
 if request_key is null then raise exception using errcode='PT400',message='invalid_input'; end if;
 if action in ('invite','reinstate') then
  if not reserve_internal.has_capability(target,'members.invite') or role_code is null or role_code not in ('reception','staff')
   or email is null or length(email)>254 or code is null or code !~ '^[a-f0-9]{64}$' then raise insufficient_privilege; end if;
  select id into strict rid from reserve.roles where kind='SYSTEM' and roles.code=role_code;
  if action='reinstate' then
   if not reserve_internal.has_capability(target,'members.manage') then raise insufficient_privilege; end if;
   select user_id into recipient from reserve.memberships where tenant_id=target and id=member and status='REVOKED' and user_id<>actor;
   if recipient is null then raise insufficient_privilege; end if;
   select role_id into strict old_role from reserve.membership_roles where membership_id=member;
   if old_role not in ('10000000-0000-4000-8000-000000000003','10000000-0000-4000-8000-000000000004') then raise insufficient_privilege; end if;
  end if;
  verifier:=extensions.digest(code,'sha256');
  select * into inv from reserve_internal.invitations i where tenant_id=target and i.request_key=practice_team.request_key;
  if found then
   if inv.target_user_id is not distinct from recipient and inv.inviter_user_id=actor and inv.target_email=lower(trim(email)) and inv.token_verifier=verifier
    and exists(select from reserve_internal.invitation_roles where invitation_id=inv.id and role_id=rid) then return jsonb_build_object('id',inv.id); end if;
   raise exception using errcode='PT409',message='key_conflict';
  end if;
  insert into reserve_internal.invitations(tenant_id,target_email,target_user_id,inviter_user_id,inviter_membership_id,expires_at,request_key,request_fingerprint,token_verifier)
   values(target,lower(trim(email)),recipient,actor,acting,now()+interval '168 hours',request_key,extensions.digest((case when recipient is null then jsonb_build_array(target,lower(trim(email)),rid) else jsonb_build_array('reinstate',member,target,lower(trim(email)),rid) end)::text,'sha256'),verifier)
   returning id into inv.id;
  insert into reserve_internal.invitation_roles(invitation_id,role_id) values(inv.id,rid);
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'invitation.created','USER',actor,acting,'invitation',inv.id,request_key);
  set constraints all immediate;
  return jsonb_build_object('id',inv.id);
 elsif action='withdraw-invite' then
  update reserve_internal.invitations set revoked_at=clock_timestamp(),revoked_by_membership_id=acting,revocation_reason='CANCELLED'
   where id=member and tenant_id=target and accepted_at is null and revoked_at is null;
  if not found then raise exception using errcode='PT409',message='stale_invitation'; end if;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'invitation.revoked','USER',actor,acting,'invitation',member,request_key);
 elsif action='withdraw-member' then
  update reserve.memberships m set status='REVOKED' where m.id=member and m.tenant_id=target and m.user_id<>actor and m.status='ACTIVE'
   and not exists(select from reserve.membership_roles mr join reserve.roles r on r.id=mr.role_id where mr.membership_id=m.id and (r.kind<>'SYSTEM' or r.code not in ('staff','reception')));
  if not found then raise exception using errcode='PT409',message='member_unavailable'; end if;
  insert into reserve.audit_events(tenant_id,action,actor_type,actor_user_id,actor_membership_id,target_type,target_id,correlation_id)
   values(target,'membership.revoked','USER',actor,acting,'membership',member,request_key);
 else raise exception using errcode='PT400',message='invalid_input'; end if;
 set constraints all immediate;
 return jsonb_build_object('id',member);
end $$;

revoke create on schema reserve_internal from reserve_impact_reader,reserve_team_executor;
revoke reserve_impact_reader,reserve_team_executor,reserve_schedule_executor from postgres;
notify pgrst,'reload schema';
commit;
