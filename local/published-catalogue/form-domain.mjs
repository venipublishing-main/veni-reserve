import assert from "node:assert/strict";
import console from "node:console";
import { sql, uuid, request } from "../practitioner-schedules/fixture.mjs";

export async function domainProof(f, foreign, ids) {
  const t = uuid(f.target),
    other = uuid(foreign.target),
    question = uuid(ids.material),
    policy = uuid(ids.terms);
  sql(`begin;
    do $$declare a uuid;b uuid;c uuid;primary_person uuid;appt uuid;bad uuid;
    begin
      a:=reserve_internal.new_unverified_customer('${t}','Ash','Clay',' Shared@Example.Invalid ',null);
      b:=reserve_internal.new_unverified_customer('${t}','Ash','Clay','shared@example.invalid',null);
      c:=reserve_internal.new_unverified_customer('${other}','Ash','Clay','shared@example.invalid',null);
      if a=b or a=c or b=c or (select count(*) from reserve_internal.customer_profiles where email='shared@example.invalid' and tenant_id='${t}')<>2 then raise exception 'Unverified identity conflation';end if;
      select customer_id,appointment_id into strict primary_person,appt from reserve_internal.booking_participants where tenant_id='${t}' limit 1;
      begin
        insert into reserve_internal.booking_people_context values('${t}',appt,primary_person,c,'carer','email','shared@example.invalid','Ash Clay','Jo Clay');
        raise exception 'Accepted foreign booker';
      exception when foreign_key_violation then null;end;
      insert into reserve_internal.booking_people_context values('${t}',appt,primary_person,a,'carer','email','shared@example.invalid','Ash Clay','Jo Clay');
      insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,channel) values('${t}',appt,'${question}',1,'"clay"','customer_booking');
      insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,channel) values('${t}',appt,'${policy}',1,true,'customer_booking');
      insert into reserve_internal.booking_form_revisions select tenant_id,item_id,family,2,service_id,location_id,kind,'New wording',required,rules from reserve_internal.booking_form_revisions where tenant_id='${t}' and item_id in ('${policy}','${question}') and revision=1;
      update reserve_internal.booking_form_items set published_revision=2 where tenant_id='${t}' and id in ('${policy}','${question}');
      if not exists(select from reserve_internal.booking_answers e join reserve_internal.booking_form_revisions r using(tenant_id,item_id,revision,family)
        where e.appointment_id=appt and r.wording like 'Which practice%' and r.rules#>>'{options,0,label}'='Studio clay') then raise exception 'Lost answer context';end if;
      if not exists(select from reserve_internal.booking_consent_evidence e join reserve_internal.booking_form_revisions r using(tenant_id,item_id,revision,family)
        where e.appointment_id=appt and e.choice and r.wording like 'I acknowledge%') then raise exception 'Lost consent context';end if;
      begin delete from reserve_internal.booking_consent_evidence where appointment_id=appt;raise exception 'Deleted evidence';exception when check_violation then null;end;
      begin update reserve_internal.booking_form_revisions set wording='Changed';raise exception 'Rewrote history';exception when check_violation then null;end;
    end$$;
    rollback;`);
  for (const role of [
    "anon",
    "authenticated",
    "reserve_sample_day_transport",
  ]) {
    for (const table of [
      "customers",
      "customer_profiles",
      "booking_people_context",
      "booking_answers",
      "booking_consent_evidence",
      "booking_form_revisions",
    ]) {
      assert.equal(
        sql(
          `select has_table_privilege('${role}','reserve_internal.${table}','select,insert,update,delete')`,
        ),
        "f",
      );
    }
    assert.equal(
      sql(
        `select has_function_privilege('${role}','reserve_internal.new_unverified_customer(uuid,text,text,text,text)','execute')`,
      ),
      "f",
    );
  }
  for (const path of [
    "/rest/v1/customers",
    "/rest/v1/customer_profiles",
    "/rest/v1/booking_consent_evidence",
    "/rest/v1/rpc/new_unverified_customer",
    "/rest/v1/rpc/form_context",
  ]) {
    const res = await request(path);
    assert.ok([401, 403, 404].includes(res.status));
  }
  console.log(
    "PASS private customer separation, tenant FKs, immutable exact-revision answer and consent history, rollback and denied client privileges",
  );
}
