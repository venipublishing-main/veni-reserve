-- Website adoption candidate after the accepted 36-version ledger.
begin;
grant reserve_link_lifecycle,reserve_staff_link_manager,reserve_lifecycle_executor to postgres;
grant create on schema reserve_internal to reserve_link_lifecycle,reserve_staff_link_manager,reserve_lifecycle_executor;

-- Older explicit withdrawals were not recorded on decisions. Preserve all
-- assignments and receipts, and require fresh verification for unused keys
-- on pairs with any historical explicit withdrawal (timestamps cannot order commits).
update reserve_internal.staff_link_decisions d set withdrawn_at=statement_timestamp()
 where d.withdrawn_at is null and exists (
   select from reserve_internal.staff_user_links l where (l.tenant_id,l.staff_id,l.user_id)=(d.tenant_id,d.staff_id,d.member_user)
     and l.revoked_by is not null)
 and not exists (select from reserve_internal.staff_user_links l where (l.tenant_id,l.established_by,l.creation_key)=(d.tenant_id,d.manager_id,d.creation_key));

create function reserve_internal.retire_explicit_link_decisions() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  update reserve_internal.staff_link_decisions set withdrawn_at=new.revoked_at
   where tenant_id=new.tenant_id and staff_id=new.staff_id and member_user=new.user_id and withdrawn_at is null;
  return new;
end $$;
alter function reserve_internal.retire_explicit_link_decisions() owner to reserve_link_lifecycle;
revoke all on function reserve_internal.retire_explicit_link_decisions() from public,anon,authenticated,service_role;
create trigger retire_explicit_link_decisions after update of revoked_at on reserve_internal.staff_user_links
 for each row when(old.revoked_at is null and new.revoked_at is not null and new.revoked_by is not null)
 execute function reserve_internal.retire_explicit_link_decisions();

create or replace function reserve_internal.set_staff_user_link(target uuid, staff uuid, member_user uuid,
  revoke_link boolean, expected_link uuid)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare actor uuid:=reserve_internal.schedule_actor(); retired uuid;
begin
  if not reserve_internal.staff_link_admin(target) or actor=member_user then
    return '{"error":"access_denied"}'; end if;
  if staff is null or member_user is null or revoke_link is null then return '{"error":"invalid_link"}'; end if;
  if not revoke_link then return '{"error":"creation_key_required"}'; end if;

  -- Use the same lock order as preparation and establishment.
  insert into reserve_internal.staff_link_fences as f values(target,1)
    on conflict(tenant_id) do update set generation=f.generation+1;
  update reserve_internal.staff_user_links set revoked_at=statement_timestamp(),revoked_by=actor
    where tenant_id=target and staff_id=staff and user_id=member_user and id=expected_link and revoked_at is null
    returning id into retired;
  if retired is null then return '{"error":"link_conflict"}'; end if;
  return jsonb_build_object('link',retired,'revoked',true);
end $$;


-- A lost verification reply can be reconciled without issuing a new decision.
create function reserve_internal.read_staff_verification(target uuid,staff uuid,member_user uuid,decision_key uuid)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare issued uuid;
begin
  if not reserve_internal.staff_link_admin(target) then return '{"error":"access_denied"}'; end if;
  select d.creation_key into issued from reserve_internal.staff_link_decisions d where d.tenant_id=target
    and d.manager_id=reserve_internal.schedule_actor() and d.staff_id=staff and d.member_user=read_staff_verification.member_user
    and d.decision_key=read_staff_verification.decision_key and d.withdrawn_at is null;
  return jsonb_build_object('creation_key',issued);
end $$;
alter function reserve_internal.read_staff_verification(uuid,uuid,uuid,uuid) owner to reserve_staff_link_manager;
create function public.reserve_read_staff_verification(target uuid,staff uuid,member_user uuid,decision_key uuid)
returns jsonb language sql stable security invoker set search_path='' as $$select reserve_internal.read_staff_verification($1,$2,$3,$4)$$;
revoke all on function reserve_internal.read_staff_verification(uuid,uuid,uuid,uuid),public.reserve_read_staff_verification(uuid,uuid,uuid,uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.read_staff_verification(uuid,uuid,uuid,uuid),public.reserve_read_staff_verification(uuid,uuid,uuid,uuid) to authenticated;

-- All callers of the legacy confirmation operation pass through this delegate.
-- Keep the shared authority helper and the other M4 commands intact.
create or replace function reserve_internal.confirm_operator_appointment(target uuid,booking uuid,expected integer,request_key uuid,new_confirmation text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
begin
  if not reserve_internal.has_capability(target,'tenant.read') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  return reserve_internal.change_appointment(target,booking,expected,request_key,'confirmation_changed',null,null,null,null,null,new_confirmation);
end $$;

-- Include the actual update capability in the selected tenant's existing projection.
grant reserve_workspace_reader to postgres;
create or replace function reserve_internal.workspace_context(target uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare choices jsonb; selected_id uuid := target; selected jsonb;
begin
  if reserve_internal.schedule_actor() is null then return '{"error":"access_denied"}'; end if;
  select coalesce(jsonb_agg(jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name)
    order by s.display_name nulls last,t.id),'[]') into choices
    from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id;
  if selected_id is null and jsonb_array_length(choices)=1 then selected_id := (choices->0->>'id')::uuid; end if;
  if selected_id is not null then
    select jsonb_build_object('id',t.id,'status',t.status,'name',s.display_name,'timezone',s.timezone,
      'locale',s.default_locale,'currency',s.default_currency,'staffPlural',s.staff_member_plural,
      'capabilities', coalesce((select jsonb_agg(code order by code) from unnest(array[
        'tenant.read','tenant.settings_manage','calendar.read_all','calendar.read_own','appointments.read_all',
        'appointments.read_own','appointments.update_all','customers.read_all','customers.read_assigned','staff.read','staff.manage',
        'services.read','services.manage','availability.read_all','availability.read_own','resources.manage',
        'communications.read','themes.read','themes.edit','reports.view','integrations.read']) c(code)
        where t.status in ('SETUP','ACTIVE') and reserve_internal.has_capability(t.id,code)),'[]'))
    into selected from reserve.tenants t left join reserve_internal.tenant_business_settings s on s.tenant_id=t.id
    where t.id=selected_id;
    if selected is null then return '{"error":"tenant_unavailable"}'; end if;
  end if;
  return jsonb_build_object('choices',choices,'selected',selected);
end $$;
revoke reserve_workspace_reader from postgres;

-- Receipt lookup and the optional command share one transaction snapshot.
-- Only M4 writes the revision, receipt, immutable history and outbox.
create function reserve_internal.confirm_pending_appointment(target uuid,booking uuid,expected integer,request_key uuid,receipt_only boolean)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare current_visit record;
begin
  if not reserve_internal.has_capability(target,'tenant.read')
     or not reserve_internal.appointment_authority(target,'appointments.read_all')
     or not reserve_internal.appointment_authority(target,'appointments.update_all') then
    raise exception using errcode='PT403',message='unauthorized';
  end if;
  if current_setting('transaction_isolation')<>'serializable' then raise exception using errcode='PT503',message='transaction_unavailable'; end if;
  if num_nonnulls(booking,expected,request_key,receipt_only)<>4 or expected<1 then raise exception using errcode='PT400',message='invalid_input'; end if;

  if not exists(select from reserve_internal.appointment_mutation_receipts r
      where r.tenant_id=target and r.actor_user_id=reserve_internal.schedule_actor()
        and r.operation='confirmation_changed' and r.request_key=confirm_pending_appointment.request_key) then
    if receipt_only then return '{"recorded":false}'; end if;
    select a.revision,a.status,a.confirmation into current_visit from reserve_internal.appointments a where a.tenant_id=target and a.id=booking;
    if not found then raise exception using errcode='PT409',message='subject_unavailable'; end if;
    if current_visit.revision<>expected then raise exception using errcode='PT409',message='revision_conflict'; end if;
    if current_visit.confirmation<>'PENDING' or not reserve_internal.consumes_capacity(current_visit.status) then
      raise exception using errcode='PT409',message='invalid_state'; end if;
  end if;
  -- On a receipt hit M4 validates its complete fingerprint and returns before
  -- touching the booking fence, including when the current revision moved on.
  return reserve_internal.confirm_operator_appointment(target,booking,expected,request_key,'CONFIRMED');
end $$;
alter function reserve_internal.confirm_pending_appointment(uuid,uuid,integer,uuid,boolean) owner to reserve_lifecycle_executor;
create function public.reserve_confirm_pending_appointment(target uuid,booking uuid,expected integer,request_key uuid,receipt_only boolean)
returns jsonb language sql volatile security invoker set search_path='' set default_transaction_isolation='serializable' as $$
  select reserve_internal.confirm_pending_appointment($1,$2,$3,$4,$5)
$$;
revoke all on function reserve_internal.confirm_pending_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_confirm_pending_appointment(uuid,uuid,integer,uuid,boolean) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.confirm_pending_appointment(uuid,uuid,integer,uuid,boolean),
  public.reserve_confirm_pending_appointment(uuid,uuid,integer,uuid,boolean) to authenticated;
revoke create on schema reserve_internal from reserve_link_lifecycle,reserve_staff_link_manager,reserve_lifecycle_executor;
revoke reserve_link_lifecycle,reserve_staff_link_manager,reserve_lifecycle_executor from postgres;
notify pgrst,'reload schema';
commit;
