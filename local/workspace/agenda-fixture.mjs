import { randomUUID } from "node:crypto";

// Called only with the loopback stack's guarded SQL connection and synthetic membership.
export function seedAgenda(
  sql,
  target,
  actor,
  start,
  pairs = 4,
  spacing = 3600000,
) {
  const [service, location, otherLocation, staff, otherStaff, customer] =
    Array.from({ length: 6 }, () => randomUUID());
  sql(`begin isolation level serializable;
    update reserve.tenants set status='ACTIVE' where id='${target}';
    insert into reserve_internal.locations(id,tenant_id,name,kind,revision) values
      ('${location}','${target}','Oak Room','PHYSICAL',1),('${otherLocation}','${target}','Garden Studio','PHYSICAL',1);
    insert into reserve_internal.services(id,tenant_id,name,duration_minutes,price_display,buffer_before_minutes,buffer_after_minutes,revision)
      values('${service}','${target}','Consultation',30,'HIDDEN',0,0,1);
    insert into reserve_internal.staff_members(id,tenant_id,name,status,revision) values
      ('${staff}','${target}','Alex Vale','ACTIVE',1),('${otherStaff}','${target}','Mira Lane','ACTIVE',1);
    insert into reserve_internal.customers(id,tenant_id) values('${customer}','${target}');
    insert into reserve_internal.customer_profiles values('${target}','${customer}','Robin','Example','synthetic@example.invalid',null);
    commit`);
  function visits(at, count, step, duration) {
    sql(`begin isolation level serializable;
      with added as (
        insert into reserve_internal.appointments(tenant_id,booking_ref,staff_id,service_id,location_id,status,
          confirmation,booking_source,action_source,actor_user_id,revision,service_name,staff_name,location_name,
          practitioner_timezone,location_timezone,duration_minutes,buffer_before_minutes,buffer_after_minutes,notice_minutes,horizon_days,grid_minutes,start_ms)
        select '${target}',upper(substr(gen_random_uuid()::text,1,22)),p.staff_id,'${service}',p.location_id,'SCHEDULED',
          (case when i%3=0 then 'DECLINED' when i%3=1 then 'CONFIRMED' else 'PENDING' end)::reserve_internal.appointment_confirmation,
          'ADMIN','ADMIN','${actor}',1,'Consultation',p.staff_name,p.location_name,'UTC','UTC',${duration},0,0,0,30,5,
          ${at}::bigint+i::bigint*${step}
        from generate_series(0,${count - 1}) i cross join (values
          ('${staff}'::uuid,'${location}'::uuid,'Alex Vale','Oak Room'),
          ('${otherStaff}'::uuid,'${otherLocation}'::uuid,'Mira Lane','Garden Studio')) p(staff_id,location_id,staff_name,location_name)
        returning tenant_id,id)
      insert into reserve_internal.booking_participants select tenant_id,id,'${customer}','PRIMARY' from added;
      commit`);
  }
  visits(start, pairs, spacing, Math.min(30, spacing / 60000));
  return { staff, otherStaff, location, otherLocation, visits };
}
