-- Website-owned forward candidate after the operational Calendar.
begin;
grant reserve_staff_link_manager, reserve_agenda_reader to postgres;
grant create on schema reserve_internal to reserve_staff_link_manager;

-- Every new assignment needs a durable manager decision. Historical rows keep
-- their original keys (including NULL) and remain revocable by their exact ID.
alter policy manage_links_add on reserve_internal.staff_user_links
  with check (creation_key is not null and established_by=reserve_internal.schedule_actor() and revoked_at is null);

create or replace function reserve_internal.set_staff_user_link(target uuid, staff uuid, member_user uuid,
  revoke_link boolean, expected_link uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); retired uuid;
begin
  if not reserve_internal.staff_link_admin(target) or actor=member_user then
    return '{"error":"access_denied"}'; end if;
  if staff is null or member_user is null or revoke_link is null then return '{"error":"invalid_link"}'; end if;
  if not revoke_link then return '{"error":"creation_key_required"}'; end if;

  update reserve_internal.staff_user_links set revoked_at=statement_timestamp(),revoked_by=actor
    where tenant_id=target and staff_id=staff and user_id=member_user and id=expected_link and revoked_at is null
    returning id into retired;
  if retired is null then return '{"error":"link_conflict"}'; end if;
  return jsonb_build_object('link',retired,'revoked',true);
end $$;

revoke create on schema reserve_internal from reserve_staff_link_manager;
-- Run the ACL changes while the migration user can act for each owner.
revoke all on function reserve_internal.set_staff_user_link(uuid,uuid,uuid,boolean,uuid),
  reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid),
  reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text) from public,anon,service_role;
grant execute on function reserve_internal.set_staff_user_link(uuid,uuid,uuid,boolean,uuid),
  reserve_internal.today_agenda(uuid,date,uuid,text,bigint,uuid),
  reserve_internal.calendar_page(uuid,date,integer,uuid,uuid,bigint,uuid,text) to authenticated;
revoke reserve_staff_link_manager, reserve_agenda_reader from postgres;
commit;
