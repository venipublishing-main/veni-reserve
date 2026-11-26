import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { submitOperatorBooking } from '../../app/lib/operator-booking.server.ts';
import { changeOperatorAppointment } from '../../app/lib/operator-appointment.server.ts';
import { withBusiness } from './acceptance-fixture.mjs';
import { ok, rpc, sql, uuid } from './fixture.mjs';

export const minute = 60_000;
export const at = (day, hour=9) => Date.UTC(2026,10,day,hour);
const tables = ['appointments','appointment_history','booking_participants','operator_booking_requests',
  'appointment_mutation_receipts','appointment_outbox'];

export function committed(result) {
  assert.ok(result.ok,JSON.stringify(result));
  return result.receipt;
}

export async function withEngine(run, sharedClient) {
  return withBusiness(async business => {
    const {target,token,people,locations,services} = business;
    const location=locations[0].id, service=services[0].id, customer=randomUUID();
    sql(`begin isolation level serializable;
      update reserve.tenants set status='ACTIVE' where id='${target}';
      insert into reserve_internal.customers values('${customer}','${target}');
      insert into reserve_internal.operator_booking_gates(tenant_id) values('${target}');
      insert into reserve_internal.operator_booking_locations values('${target}','${location}',false,false);
      insert into reserve_internal.operator_booking_services values('${target}','${location}','${service}',false);
      commit;`);
    async function add() {
      const id=await business.addPerson();
      sql(`insert into reserve_internal.operator_booking_policies values('${target}','${id}',15,false)`);
      return id;
    }
    const proposal=(start_ms, practitioner=people[0])=>({target,location,service,customer,start_ms,practitioner,
      selection:practitioner===null?'NO_PREFERENCE':'NAMED',request_key:randomUUID()});
    const command=(operation,booking,expected,fields={})=>({operation,args:{target,booking,expected,request_key:randomUUID(),...fields}});
    const move=(booking,expected,start_ms,practitioner=people[0])=>command('rescheduled',booking,expected,
      {start_ms,practitioner,selection:practitioner===null?'NO_PREFERENCE':'NAMED',location:null,service:null});
    const cancel=(booking,expected)=>command('cancelled',booking,expected,{reason:'CUSTOMER_REQUEST'});
    const status=(booking,expected,new_status)=>command('status_changed',booking,expected,{new_status});
    const confirm=(booking,expected,new_confirmation)=>command('confirmation_changed',booking,expected,{new_confirmation});
    const create=(q,call=args=>rpc(token,'create_operator_appointment',args))=>submitOperatorBooking(call,q);
    const change=(cmd,call=(name,args)=>rpc(token,name,args))=>changeOperatorAppointment(call,cmd);
    const read=async booking=>ok(await rpc(token,'operator_appointment',{target,booking}));
    const occupancy=async (practitioner,from_ms,until_ms)=>ok(await rpc(token,'read_appointment_occupancy',{target,practitioner,from_ms,until_ms}));
    await run({...business,service,location,customer,add,proposal,create,change,move,cancel,status,confirm,read,occupancy});
  },sharedClient);
}

// One PostgreSQL snapshot across all six relations. Only tenants created by this harness are supplied.
export function records(target) {
  return JSON.parse(sql('select jsonb_build_object('+tables.map(table=>
    `'${table}',(select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]') from reserve_internal.${table} t where tenant_id='${uuid(target)}')`).join(',')+')'));
}

export function audit(target) {
  const data=records(target);
  const active=[];
  for (const a of data.appointments) {
    const own=t=>data[t].filter(row=>row.appointment_id===a.id).sort((l,r)=>l.revision-r.revision);
    const history=own('appointment_history'), events=own('appointment_outbox'), changes=own('appointment_mutation_receipts');
    const creates=own('operator_booking_requests');
    assert.equal(creates.length,1);assert.equal(creates[0].actor_user_id,history[0].actor_user_id);
    const participants=own('booking_participants');
    assert.equal(participants.length,1);assert.equal(participants[0].participant_role,'PRIMARY');
    assert.equal(participants[0].customer_id,creates[0].fingerprint.at(-1));
    assert.equal(history.length,a.revision);assert.equal(events.length,a.revision);assert.equal(changes.length,a.revision-1);
    for (let i=0;i<history.length;i++) {
      const h=history[i], previous=i?history[i-1].new_snapshot:null;
      assert.deepEqual(h.previous_snapshot,previous);
      assert.equal(h.revision,i+1);assert.equal(h.new_snapshot.revision,i+1);
      assert.equal(h.new_snapshot.id,a.id);assert.equal(h.new_snapshot.booking_ref,a.booking_ref);
      assert.equal(h.new_snapshot.created_at,a.created_at);assert.equal(h.new_snapshot.booking_source,'ADMIN');
      assert.equal(h.new_snapshot.actor_user_id,h.actor_user_id);
      assert.equal(events[i].revision,i+1);assert.equal(events[i].processing_state,'PENDING');
      assert.equal(events[i].event_type,'appointment.'+(i?changes[i-1].operation:'created'));
      if (i) {assert.equal(changes[i-1].revision,i+1);assert.equal(changes[i-1].actor_user_id,h.actor_user_id);}
    }
    assert.deepEqual(history.at(-1).new_snapshot,a);
    if (['SCHEDULED','CHECKED_IN','IN_PROGRESS'].includes(a.status)) active.push(a);
  }
  for (const [i,a] of active.entries()) for (const b of active.slice(i+1)) {
    if (a.staff_id===b.staff_id) assert.ok(a.start_ms-a.buffer_before_minutes*minute>=b.service_end_ms+b.buffer_after_minutes*minute ||
      b.start_ms-b.buffer_before_minutes*minute>=a.service_end_ms+a.buffer_after_minutes*minute,'conflicting active allocations');
  }
  const ids=new Set(data.appointments.map(a=>a.id));
  for(const t of tables.slice(1)) assert.ok(data[t].every(row=>ids.has(row.appointment_id)),'orphan in '+t);
  return data;
}

export async function fixedCommitClock(run, instant = null) {
  const set=expression=>sql("create or replace function reserve_internal.operator_commit_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select "+expression+"$$");
  // Public and operator fixture roles can read their canonical commit clock.
  const expression=instant===null ? 'reserve_internal.booking_evaluation_time()' : "'"+new Date(instant).toISOString()+"'::timestamptz";
  set(expression);
  try { await run(); } finally { set('clock_timestamp()'); }
}
