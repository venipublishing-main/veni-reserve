-- Only the four catalogue reads used by private named selection are changed.
-- The appointment writer and booking permission checks at commit remain live.
begin;

create function reserve_internal.current_booking_tenants() returns setof uuid
language sql stable security definer set search_path='' as $$
  select p.tenant_id
    from reserve_internal.current_permission_rows(array['tenant.read','appointments.create'],true) p
    join reserve.tenants t on t.id=p.tenant_id and t.status='ACTIVE'
   group by p.tenant_id
  having count(distinct p.code)=2
$$;
alter function reserve_internal.current_booking_tenants() owner to postgres;
revoke all on function reserve_internal.current_booking_tenants() from public,anon,authenticated,service_role;
grant execute on function reserve_internal.current_booking_tenants() to reserve_booking_executor;

alter policy operator_booking_read on reserve_internal.services using
  (tenant_id in (select reserve_internal.current_booking_tenants()));
alter policy operator_booking_read on reserve_internal.locations using
  (tenant_id in (select reserve_internal.current_booking_tenants()));
alter policy operator_booking_read on reserve_internal.staff_members using
  (tenant_id in (select reserve_internal.current_booking_tenants()));
alter policy operator_booking_read on reserve_internal.eligibility_links using
  (tenant_id in (select reserve_internal.current_booking_tenants()));

notify pgrst,'reload schema';
commit;
