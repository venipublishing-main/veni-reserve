-- Website-owned adoption candidate. No live publication adapter or client grant.
begin;
create table reserve_internal.public_booking_principals (
  tenant_id uuid not null references reserve.tenants(id), id uuid not null,
  active_transaction xid8, primary key(tenant_id,id)
);
create unique index public_booking_scope_xid on reserve_internal.public_booking_principals(active_transaction)
  where active_transaction is not null;
create table reserve_internal.public_booking_receipts (
  tenant_id uuid not null, principal_id uuid not null, request_key uuid not null,
  operation text not null default 'public_create' check(operation='public_create'),
  slug text not null, generation uuid not null, credential_hash bytea not null check(octet_length(credential_hash)=32),
  fingerprint bytea not null check(octet_length(fingerprint)=32), appointment_id uuid not null,
  recovery_until timestamptz not null, confirmation jsonb not null,
  primary key(tenant_id,principal_id,operation,request_key), unique(tenant_id,appointment_id),
  unique(slug,request_key,credential_hash),
  foreign key(tenant_id,principal_id) references reserve_internal.public_booking_principals(tenant_id,id),
  foreign key(tenant_id,appointment_id) references reserve_internal.appointments(tenant_id,id)
);
alter table reserve_internal.public_booking_receipts enable row level security;
alter table reserve_internal.public_booking_principals enable row level security;
revoke all on reserve_internal.public_booking_principals,reserve_internal.public_booking_receipts from public,anon,authenticated,service_role;
create trigger retain_public_receipt before update or delete or truncate on reserve_internal.public_booking_receipts
  for each statement execute function reserve_internal.reject_mutation();

alter table reserve_internal.appointments add column origin_principal_id uuid,
  alter column actor_user_id drop not null,
  add foreign key(tenant_id,origin_principal_id) references reserve_internal.public_booking_principals(tenant_id,id),
  add check((booking_source='PUBLIC_BOOKING')=(origin_principal_id is not null)),
  add check((action_source='PUBLIC_BOOKING')=(actor_user_id is null)),
  add check(action_source<>'PUBLIC_BOOKING' or (revision=1 and booking_source='PUBLIC_BOOKING'));
alter table reserve_internal.appointment_history add column actor_principal_id uuid,
  alter column actor_user_id drop not null,
  add foreign key(tenant_id,actor_principal_id) references reserve_internal.public_booking_principals(tenant_id,id),
  add check((action_source='PUBLIC_BOOKING')=(actor_principal_id is not null)),
  add check((actor_user_id is null)=(actor_principal_id is not null)),
  add check(actor_principal_id is null or revision=1);

create function reserve_internal.protect_booking_origin() returns trigger
language plpgsql security invoker set search_path='' as $$begin
  if old.origin_principal_id is distinct from new.origin_principal_id then
    raise exception using errcode='23514',message='Immutable booking origin';
  end if;
  return new;
end$$;
create trigger protect_booking_origin before update on reserve_internal.appointments
  for each row execute function reserve_internal.protect_booking_origin();

-- Keep new snapshots equal to the complete typed row. Only normalize the predecessor
-- when joining a pre-upgrade snapshot to its first post-upgrade revision.
create function reserve_internal.attribute_booking_history() returns trigger
language plpgsql security invoker set search_path='' as $$
declare predecessor jsonb;
begin
  if new.action_source='PUBLIC_BOOKING' then new.actor_principal_id:=(new.new_snapshot->>'origin_principal_id')::uuid; end if;
  if new.revision>1 then
    select h.new_snapshot into strict predecessor from reserve_internal.appointment_history h
      where h.tenant_id=new.tenant_id and h.appointment_id=new.appointment_id and h.revision=new.revision-1;
    if not predecessor?'origin_principal_id' and new.previous_snapshot->>'origin_principal_id' is null then
      new.previous_snapshot:=new.previous_snapshot-'origin_principal_id';
    end if;
    if new.previous_snapshot is distinct from predecessor then
      raise exception using errcode='23514',message='Inconsistent appointment history predecessor';
    end if;
  end if;
  return new;
end$$;
create trigger attribute_booking_history before insert on reserve_internal.appointment_history
  for each row execute function reserve_internal.attribute_booking_history();
revoke all on function reserve_internal.attribute_booking_history(),reserve_internal.protect_booking_origin() from public,anon,authenticated,service_role;

-- The protected writer alone may establish a read scope for the duration of its call.
create role reserve_public_scope_reader nologin noinherit nobypassrls;
grant reserve_public_scope_reader to postgres;
grant usage,create on schema reserve_internal to reserve_public_scope_reader;
grant select(tenant_id,active_transaction) on reserve_internal.public_booking_principals to reserve_public_scope_reader;
create policy active_scope on reserve_internal.public_booking_principals for select to reserve_public_scope_reader
  using(active_transaction=pg_current_xact_id_if_assigned());
create function reserve_internal.public_booking_scope(target uuid) returns boolean
language sql stable security definer set search_path='' as $$
  select exists(select from reserve_internal.public_booking_principals where tenant_id=target and active_transaction=pg_current_xact_id_if_assigned())
$$;
alter function reserve_internal.public_booking_scope(uuid) owner to reserve_public_scope_reader;
revoke create on schema reserve_internal from reserve_public_scope_reader;
revoke all on function reserve_internal.public_booking_scope(uuid) from public,anon,authenticated,service_role;
grant execute on function reserve_internal.public_booking_scope(uuid) to reserve_schedule_executor;
revoke reserve_public_scope_reader from postgres;
create or replace function reserve_internal.schedule_access(target uuid,editing boolean) returns boolean
language sql stable security invoker set search_path='' as $$
  select case when not editing and current_setting('reserve.public_commit_scope',true)='active' and reserve_internal.public_booking_scope(target) then true
    else reserve_internal.schedule_actor() is not null and reserve_internal.tenant_access_enabled(target)
      and (reserve_internal.has_capability(target,'availability.manage_all')
        or (not editing and reserve_internal.has_capability(target,'availability.read_all'))) end
$$;
grant reserve_booking_fence_executor to postgres;
create trigger public_booking_fence after insert or update or delete on reserve_internal.booking_form_items
  for each row execute function reserve_internal.advance_booking_fence();
create trigger public_booking_fence after insert or update or delete on reserve_internal.booking_form_settings
  for each row execute function reserve_internal.advance_booking_fence();
revoke reserve_booking_fence_executor from postgres;
commit;
