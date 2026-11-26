-- Website forward candidate following the 34-version review ledger.
begin;
grant reserve_staff_link_manager,reserve_link_lifecycle to postgres;
grant create on schema reserve_internal to reserve_staff_link_manager,reserve_link_lifecycle;
create table reserve_internal.staff_link_decisions (
 tenant_id uuid not null, manager_id uuid not null, decision_key uuid not null,
 creation_key uuid not null default gen_random_uuid() unique,
 staff_id uuid not null, member_user uuid not null,
 verified_at timestamptz not null default statement_timestamp(), withdrawn_at timestamptz,
 primary key(tenant_id,manager_id,decision_key),
 foreign key(tenant_id,staff_id) references reserve_internal.staff_members(tenant_id,id),
 foreign key(tenant_id,member_user) references reserve.memberships(tenant_id,user_id),
 foreign key(tenant_id,manager_id) references reserve.memberships(tenant_id,user_id),
 check(manager_id<>member_user)
);
create index staff_decision_member on reserve_internal.staff_link_decisions(tenant_id,member_user) where withdrawn_at is null;
create index staff_decision_staff on reserve_internal.staff_link_decisions(tenant_id,staff_id) where withdrawn_at is null;
alter table reserve_internal.staff_link_decisions enable row level security;
revoke all on reserve_internal.staff_link_decisions from public,anon,authenticated,service_role;
grant select on reserve_internal.staff_link_decisions to reserve_staff_link_manager,reserve_link_lifecycle;
grant insert(tenant_id,manager_id,decision_key,staff_id,member_user) on reserve_internal.staff_link_decisions to reserve_staff_link_manager;
grant update(withdrawn_at) on reserve_internal.staff_link_decisions to reserve_link_lifecycle;
create policy own_decision on reserve_internal.staff_link_decisions for select to reserve_staff_link_manager using(manager_id=reserve_internal.schedule_actor());
create policy record_decision on reserve_internal.staff_link_decisions for insert to reserve_staff_link_manager with check(manager_id=reserve_internal.schedule_actor() and withdrawn_at is null);
create policy lifecycle_read on reserve_internal.staff_link_decisions for select to reserve_link_lifecycle using(true);
create policy lifecycle_end on reserve_internal.staff_link_decisions for update to reserve_link_lifecycle using(withdrawn_at is null) with check(withdrawn_at is not null);
grant select,insert,update(generation) on reserve_internal.staff_link_fences to reserve_staff_link_manager;
create policy manager_fence on reserve_internal.staff_link_fences to reserve_staff_link_manager using(true) with check(true);

create function reserve_internal.prepare_staff_link(target uuid,staff uuid,member_user uuid,decision_key uuid) returns jsonb
language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); issued_key uuid;
begin
 if not reserve_internal.staff_link_admin(target) or actor=member_user then return '{"error":"access_denied"}'; end if;
 if decision_key is null or staff is null or member_user is null then return '{"error":"invalid_link"}'; end if;
 -- Share the existing per-business fence with terminal transitions and insertion.
 insert into reserve_internal.staff_link_fences as f values(target,1)
   on conflict(tenant_id) do update set generation=f.generation+1;
 if not exists(select from reserve.memberships m where m.tenant_id=target and m.user_id=member_user and m.status='ACTIVE') or
    not exists(select from reserve_internal.staff_members s where s.tenant_id=target and s.id=staff and s.status='ACTIVE') then return '{"error":"link_conflict"}'; end if;
 insert into reserve_internal.staff_link_decisions(tenant_id,manager_id,decision_key,staff_id,member_user)
 values(target,actor,decision_key,staff,member_user) on conflict do nothing;
 select d.creation_key into issued_key from reserve_internal.staff_link_decisions d where d.tenant_id=target and d.manager_id=actor and
    d.decision_key=prepare_staff_link.decision_key and d.member_user=prepare_staff_link.member_user and d.staff_id=staff and d.withdrawn_at is null;
 if issued_key is null then return '{"error":"link_conflict"}'; end if;
 return jsonb_build_object('creation_key',issued_key);
end $$;
alter function reserve_internal.prepare_staff_link(uuid,uuid,uuid,uuid) owner to reserve_staff_link_manager;
create function public.reserve_prepare_staff_link(target uuid,staff uuid,member_user uuid,decision_key uuid) returns jsonb
language sql volatile security invoker set search_path='' as $$select reserve_internal.prepare_staff_link(target,staff,member_user,decision_key)$$;
revoke all on function reserve_internal.prepare_staff_link(uuid,uuid,uuid,uuid),public.reserve_prepare_staff_link(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.prepare_staff_link(uuid,uuid,uuid,uuid),public.reserve_prepare_staff_link(uuid,uuid,uuid,uuid) to authenticated;
create or replace function reserve_internal.staff_link_transition() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
  insert into reserve_internal.staff_link_fences as f values(new.tenant_id,1)
    on conflict(tenant_id) do update set generation=f.generation+1;
  if tg_op='INSERT' then
    if not exists(select from reserve_internal.staff_link_decisions d where d.tenant_id=new.tenant_id and d.manager_id=new.established_by and d.creation_key=new.creation_key and d.staff_id=new.staff_id and d.member_user=new.user_id and d.withdrawn_at is null)
       or not exists(select from reserve.memberships where tenant_id=new.tenant_id and user_id=new.user_id and status='ACTIVE')
       or not exists(select from reserve_internal.staff_members where tenant_id=new.tenant_id and id=new.staff_id and status='ACTIVE')
       then return null; end if;
  elsif tg_table_name='memberships' then
    update reserve_internal.staff_link_decisions set withdrawn_at=statement_timestamp() where tenant_id=new.tenant_id and (member_user=new.user_id or manager_id=new.user_id) and withdrawn_at is null;
    update reserve_internal.staff_user_links set revoked_at=clock_timestamp(),withdrawal_source='membership_revoked'
      where tenant_id=new.tenant_id and user_id=new.user_id and revoked_at is null;
  else
    update reserve_internal.staff_link_decisions set withdrawn_at=statement_timestamp() where tenant_id=new.tenant_id and staff_id=new.id and withdrawn_at is null;
    update reserve_internal.staff_user_links set revoked_at=clock_timestamp(),withdrawal_source='staff_archived'
      where tenant_id=new.tenant_id and staff_id=new.id and revoked_at is null;
  end if;
  return new;
end $$;

revoke create on schema reserve_internal from reserve_staff_link_manager,reserve_link_lifecycle;
revoke reserve_staff_link_manager,reserve_link_lifecycle from postgres;
notify pgrst,'reload schema';
commit;
