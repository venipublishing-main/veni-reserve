-- Local forward candidate after v31. Website owns the shared ledger.
begin;
create role reserve_link_lifecycle nologin noinherit nobypassrls;
grant reserve_link_lifecycle,reserve_staff_link_manager to postgres;
grant usage on schema reserve,reserve_internal to reserve_link_lifecycle;
alter table reserve_internal.staff_user_links add column creation_key uuid,
  add column withdrawal_source text,
  drop constraint staff_user_links_check,
  add constraint staff_link_end_evidence check (
    (withdrawal_source is null and (revoked_at is null)=(revoked_by is null)) or
    (withdrawal_source is not null and withdrawal_source in ('membership_revoked','staff_archived','upgrade_reverification')
      and revoked_at is not null and revoked_by is null));
create unique index staff_link_creation_key on reserve_internal.staff_user_links(tenant_id,established_by,creation_key)
  where creation_key is not null;
-- v31 has no evidence proving uninterrupted authority across past reinstatements.
update reserve_internal.staff_user_links set revoked_at=statement_timestamp(),withdrawal_source='upgrade_reverification'
  where revoked_at is null;

-- Rare administrative transitions serialize per business independently of booking.
create table reserve_internal.staff_link_fences(tenant_id uuid primary key references reserve.tenants(id), generation bigint not null);
alter table reserve_internal.staff_link_fences enable row level security;
revoke all on reserve_internal.staff_link_fences from public,anon,authenticated,service_role;
grant select,insert,update(generation) on reserve_internal.staff_link_fences to reserve_link_lifecycle;
create policy link_fence on reserve_internal.staff_link_fences to reserve_link_lifecycle using(true) with check(true);
grant select(tenant_id,user_id,status) on reserve.memberships to reserve_link_lifecycle;
grant select(tenant_id,id,status) on reserve_internal.staff_members to reserve_link_lifecycle;
create policy link_live_member on reserve.memberships for select to reserve_link_lifecycle using(status='ACTIVE');
create policy link_live_staff on reserve_internal.staff_members for select to reserve_link_lifecycle using(status='ACTIVE');
grant select(tenant_id,staff_id,user_id,revoked_at),update(revoked_at,withdrawal_source) on reserve_internal.staff_user_links to reserve_link_lifecycle;
create policy link_retirement_read on reserve_internal.staff_user_links for select to reserve_link_lifecycle using(true);
create policy link_retirement_write on reserve_internal.staff_user_links for update to reserve_link_lifecycle
  using(revoked_at is null) with check(revoked_at is not null and withdrawal_source in ('membership_revoked','staff_archived'));
create function reserve_internal.staff_link_transition() returns trigger
language plpgsql volatile security definer set search_path='' as $$
begin
  insert into reserve_internal.staff_link_fences as f values(new.tenant_id,1)
    on conflict(tenant_id) do update set generation=f.generation+1;
  if tg_op='INSERT' then
    if not exists(select from reserve.memberships where tenant_id=new.tenant_id and user_id=new.user_id and status='ACTIVE')
       or not exists(select from reserve_internal.staff_members where tenant_id=new.tenant_id and id=new.staff_id and status='ACTIVE')
       then return null; end if;
  elsif tg_table_name='memberships' then
    update reserve_internal.staff_user_links set revoked_at=clock_timestamp(),withdrawal_source='membership_revoked'
      where tenant_id=new.tenant_id and user_id=new.user_id and revoked_at is null;
  else
    update reserve_internal.staff_user_links set revoked_at=clock_timestamp(),withdrawal_source='staff_archived'
      where tenant_id=new.tenant_id and staff_id=new.id and revoked_at is null;
  end if;
  return new;
end $$;
create trigger staff_link_verify before insert on reserve_internal.staff_user_links
  for each row execute function reserve_internal.staff_link_transition();
create trigger retire_member_links after update of status on reserve.memberships
  for each row when(old.status is distinct from new.status and new.status='REVOKED') execute function reserve_internal.staff_link_transition();
create trigger retire_staff_links after update of status on reserve_internal.staff_members
  for each row when(old.status is distinct from new.status and new.status='ARCHIVED') execute function reserve_internal.staff_link_transition();

grant insert(creation_key) on reserve_internal.staff_user_links to reserve_staff_link_manager;
create function reserve_internal.staff_link_admin(target uuid) returns boolean
language sql stable security invoker set search_path='' as $$
 select reserve_internal.schedule_actor() is not null and reserve_internal.has_capability(target,'tenant.read')
   and reserve_internal.has_capability(target,'members.manage') and reserve_internal.has_capability(target,'staff.manage')
   and exists(select from reserve.tenants where id=target and status='ACTIVE')
$$;
create function reserve_internal.staff_link_record(target uuid,staff uuid,member_user uuid,creation_key uuid,establish boolean)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); assignment uuid;
begin
  if not reserve_internal.staff_link_admin(target) then return '{"error":"access_denied"}'; end if;
  if staff is null or member_user is null or establish is null then return '{"error":"invalid_link"}'; end if;
  if establish then
    if member_user=actor then return '{"error":"access_denied"}'; end if;
    if creation_key is null then return '{"error":"invalid_link"}'; end if;
    insert into reserve_internal.staff_user_links(tenant_id,staff_id,user_id,established_by,creation_key)
      values(target,staff,member_user,actor,creation_key) on conflict do nothing;
  end if;
  select l.id into assignment from reserve_internal.staff_user_links l
    where l.tenant_id=target and l.staff_id=staff and l.user_id=member_user and l.revoked_at is null
      and (staff_link_record.creation_key is null or
        (l.creation_key=staff_link_record.creation_key and l.established_by=actor));
  if establish and assignment is null then return '{"error":"link_conflict"}'; end if;
  return jsonb_build_object('link',assignment);
end $$;
grant create on schema reserve_internal to reserve_link_lifecycle,reserve_staff_link_manager;
alter function reserve_internal.staff_link_transition() owner to reserve_link_lifecycle;
alter function reserve_internal.staff_link_admin(uuid) owner to reserve_staff_link_manager;
alter function reserve_internal.staff_link_record(uuid,uuid,uuid,uuid,boolean) owner to reserve_staff_link_manager;
revoke create on schema reserve_internal from reserve_link_lifecycle,reserve_staff_link_manager;
create function public.reserve_read_staff_link(target uuid,staff uuid,member_user uuid,creation_key uuid default null) returns jsonb
language sql volatile security invoker set search_path='' as $$ select reserve_internal.staff_link_record(target,staff,member_user,creation_key,false) $$;
create function public.reserve_establish_staff_link(target uuid,staff uuid,member_user uuid,creation_key uuid) returns jsonb
language sql volatile security invoker set search_path='' as $$ select reserve_internal.staff_link_record(target,staff,member_user,creation_key,true) $$;
revoke all on function reserve_internal.staff_link_transition(),reserve_internal.staff_link_admin(uuid),
 reserve_internal.staff_link_record(uuid,uuid,uuid,uuid,boolean),public.reserve_read_staff_link(uuid,uuid,uuid,uuid),
 public.reserve_establish_staff_link(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.staff_link_record(uuid,uuid,uuid,uuid,boolean),
 public.reserve_read_staff_link(uuid,uuid,uuid,uuid),public.reserve_establish_staff_link(uuid,uuid,uuid,uuid) to authenticated;
revoke reserve_link_lifecycle,reserve_staff_link_manager from postgres;
notify pgrst,'reload schema';
commit;
