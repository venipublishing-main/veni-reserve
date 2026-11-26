import assert from 'node:assert/strict';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { changeOperatorAppointment } from '../../app/lib/operator-appointment.server.ts';
import { submitOperatorBooking } from '../../app/lib/operator-booking.server.ts';
import { withBusiness } from './acceptance-fixture.mjs';
import { withFixtureClock, revokeSession, authorize, createBusiness, newUser, ok, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const schema='reserve_internal.';
const minute=60_000;
const at=(day,hour=9)=>Date.UTC(2026,10,day,hour);
const key=()=>randomUUID();
const tables=['appointments','appointment_history','appointment_outbox','booking_participants','operator_booking_requests','appointment_mutation_receipts'];
function rows(table,id) {
  const column=table==='appointments'?'id':'appointment_id';
  return JSON.parse(sql(`select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]') from ${schema}${table} t where ${column}='${uuid(id)}'`));
}
const state=id=>tables.map(table=>rows(table,id));
const clock=body=>sql("create or replace function reserve_internal.operator_commit_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select "+body+"$$");
try {
clock('reserve_internal.booking_evaluation_time()');
await withBusiness(async ({target,token,client,owner,locations,services,addPerson})=>{
  const a=await addPerson(), b=await addPerson(), site=locations[0].id, service=services[0].id, customer=key();
  sql(`begin isolation level serializable;
    update reserve.tenants set status='ACTIVE' where id='${target}';
    insert into ${schema}customers values('${customer}','${target}');
    insert into ${schema}operator_booking_gates(tenant_id) values('${target}');
    ${locations.map((l,i)=>`insert into ${schema}operator_booking_locations values('${target}','${l.id}',false,false);
      insert into ${schema}operator_booking_services values('${target}','${l.id}','${services[i].id}',false);`).join('\n')}
    insert into ${schema}operator_booking_policies values('${target}','${a}',15,false),('${target}','${b}',15,false);
    commit;`);
  const send=(change,credential=token)=>changeOperatorAppointment((name,args)=>rpc(credential,name,args),change);
  const create=(start,staff=a)=>submitOperatorBooking(args=>rpc(token,'create_operator_appointment',args),
    {target,location:site,service,start_ms:start,selection:'NAMED',practitioner:staff,customer,request_key:key()});
  async function book(start,staff) {
    const result=await create(start,staff);
    assert.ok(result.ok,JSON.stringify(result));
    return result.receipt.appointment_id;
  }
  const identity=(booking,expected)=>({target,booking,expected,request_key:key()});
  const move=(id,rev,start,changes={})=>({operation:'rescheduled',args:{...identity(id,rev),service:null,location:null,
    start_ms:start,selection:'NAMED',practitioner:a,...changes}});
  const cancel=(id,rev)=>({operation:'cancelled',args:{...identity(id,rev),reason:'CUSTOMER_REQUEST'}});
  const transition=(id,rev,new_status)=>({operation:'status_changed',args:{...identity(id,rev),new_status}});
  const confirm=(id,rev,new_confirmation)=>({operation:'confirmation_changed',args:{...identity(id,rev),new_confirmation}});
  const read=(booking,credential=token)=>rpc(credential,'operator_appointment',{target,booking});
  const project=async id=>ok(await read(id));
  async function saved(change,credential) {
    const result=await send(change,credential);
    assert.deepEqual(result,{ok:true,receipt:{appointment_id:change.args.booking,operation:change.operation,revision:change.args.expected+1}});
    return result.receipt;
  }
  async function refused(change,reason,credential) { assert.deepEqual(await send(change,credential),{ok:false,reason}); }
  async function occupied(start,staff=a) { assert.deepEqual(await create(start,staff),{ok:false,reason:'capacity_conflict'}); }

  await test('self-overlap, unchanged proposal, named reassignment and current authoritative snapshots',async()=>{
    const id=await book(at(1)), original=state(id), initial=original[0][0];
    await refused(move(id,1,at(1)),'no_change');
    await saved(move(id,1,at(1)+15*minute));
    await occupied(at(1)+30*minute);
    await saved(move(id,2,at(2),{practitioner:b}));
    await book(at(1)); await occupied(at(2),b);
    await services[1].save({price_minor_units:17500,currency_override:'ZAR'});
    const requestMove=move(id,3,at(3),{location:locations[1].id,service:services[1].id,selection:'NO_PREFERENCE',practitioner:null});
    await book(at(3)); await saved(requestMove); // service 1 now requires 45 minutes and both buffers
    const [records,journal,events,participants]=state(id);
    const current=records[0], history=journal.sort((l,r)=>l.revision-r.revision);
    for (const field of ['id','booking_ref','tenant_id','created_at','booking_source']) assert.equal(current[field],initial[field]);
    assert.deepEqual(participants,original[3]); assert.deepEqual(history[0],original[1][0]);
    assert.deepEqual(history[3].previous_snapshot,history[2].new_snapshot);
    assert.deepEqual(history[3].new_snapshot,current);
    assert.deepEqual([current.service_id,current.location_id,current.staff_id,current.status,current.price_minor_units,
      current.duration_minutes,current.buffer_before_minutes,current.buffer_after_minutes],[services[1].id,locations[1].id,b,'SCHEDULED',17500,45,5,10]);
    assert.deepEqual(history.map(h=>h.revision),[1,2,3,4]);assert.equal(events.length,4);
    const projection=await project(id);
    assert.deepEqual(Object.keys(projection).sort(),['appointment_id','booking_ref','confirmation','location_id','revision','service_end_ms','service_id','staff_id','start_ms','status']);
  });

  await test('other occupancy, exact adjacency, buffers and a one-millisecond overlap',async()=>{
    const id=await book(at(4)), blocker=await book(at(5)), original=state(id);
    await refused(move(id,1,at(5)),'capacity_conflict');await occupied(at(4));assert.deepEqual(state(id),original);
    await saved(move(id,1,at(5)+30*minute));
    await saved(move(id,2,at(4)));
    sql(`update ${schema}appointments set start_ms=start_ms+1, revision=revision+1 where id='${blocker}'`);
    await refused(move(id,3,at(5)+30*minute),'capacity_conflict');
    await services[0].save({buffer_before_minutes:5,buffer_after_minutes:10});
    await refused(move(id,3,at(5)+30*minute),'capacity_conflict');
    await refused(move(id,3,at(5)-30*minute),'capacity_conflict');
    await services[0].save({buffer_before_minutes:0,buffer_after_minutes:0});
    assert.equal((await project(id)).revision,3);
  });

  await test('concurrent moves, move versus cancellation and move versus create',async()=>{
    for(const [day,kind] of [[6,'move'],[8,'cancel'],[10,'create']]) {
      const id=await book(at(day)), next=at(day+1);
      const first=send(move(id,1,next));
      const second=kind==='move'?send(move(id,1,next+60*minute)):kind==='cancel'?send(cancel(id,1)):create(next);
      const results=await Promise.all([first,second]);
      assert.equal(results.filter(r=>r.ok).length,1,JSON.stringify(results));
      assert.equal(results.find(r=>!r.ok).reason,kind==='create'?'capacity_conflict':'revision_conflict');
      const current=await project(id);
      assert.equal(rows('appointment_history',id).length,current.revision);
      assert.equal(rows('appointment_outbox',id).length,current.revision);
      if (kind==='create') { await occupied(next);if (!results[0].ok) await occupied(at(day)); }
    }
  });

  await test('identical simultaneous move, operation-scoped replay, and stale revisions',async()=>{
    const id=await book(at(12)), m=move(id,1,at(12,10));
    const receipts=await Promise.all([saved(m),saved(m),saved(m)]);
    assert.deepEqual(receipts[0],receipts[2]);
    await refused(move(id,1,at(12,11)),'revision_conflict');
    await refused({...m,args:{...m.args,start_ms:at(12,11)}},'idempotency_conflict');
    const c=cancel(id,2);c.args.request_key=m.args.request_key;
    await saved(c); await saved(m); await saved(c);
    await refused(cancel(id,3),'invalid_state');
    const [records,journal,events,participants,,receiptsRows]=state(id);
    assert.equal(journal.length,3); assert.equal(events.length,3);
    assert.equal(events.find(e=>e.revision===3).event_type,'appointment.cancelled');
    assert.equal(receiptsRows.find(e=>e.revision===3).reason,'CUSTOMER_REQUEST');
    assert.equal(records[0].status,'CANCELLED');assert.equal(participants[0].customer_id,customer);
    assert.equal(journal.find(h=>h.revision===3).actor_user_id,owner.id);
    await book(at(12,10));
  });

  await test('M4.1 transition graph, separate confirmation, active occupancy and terminal release',async()=>{
    const id=await book(at(13));
    await refused(transition(id,1,'IN_PROGRESS'),'invalid_state');
    await refused(transition(id,1,'CANCELLED'),'invalid_input');
    await refused({...cancel(id,1),args:{...identity(id,1),reason:'arbitrary note'}},'invalid_input');
    await saved(confirm(id,1,'DECLINED'));await occupied(at(13));
    assert.equal((await project(id)).status,'SCHEDULED');
    await saved(confirm(id,2,'PENDING'));await saved(confirm(id,3,'CONFIRMED'));await saved(confirm(id,4,'NOT_REQUIRED'));
    await saved(transition(id,5,'CHECKED_IN'));await occupied(at(13));
    await refused(move(id,6,at(13,10)),'invalid_state');await refused(cancel(id,6),'invalid_state');
    await saved(transition(id,6,'IN_PROGRESS'));await occupied(at(13));
    await saved(transition(id,7,'COMPLETED'));await book(at(13));
    await refused(confirm(id,8,'DECLINED'),'invalid_state');
    for(const [day,status] of [[14,'NO_SHOW'],[15,'COMPLETED']]) {
      const next=await book(at(day));
      if(status==='NO_SHOW') await withFixtureClock(at(day)+15*minute,async()=>{
        await saved(transition(next,1,status));
        assert.equal((await project(next)).status,status);
        await book(at(day,10));
      });
      else {await saved(transition(next,1,status));await book(at(day));}
      await refused(transition(next,2,'CHECKED_IN'),'invalid_state');
    }
  });

  await test('late history and outbox errors roll back moves and cancellations including original capacity',async()=>{
    const id=await book(at(16)), original=state(id);
    for(const table of ['appointment_history','appointment_outbox']) {
      sql(`create function ${schema}fixture_abort_change() returns trigger language plpgsql as $$begin raise exception 'private diagnostic'; end$$;
        create trigger fixture_abort_change before insert on ${schema}${table} for each row when(new.appointment_id='${id}' and new.revision>1)
        execute function ${schema}fixture_abort_change()`);
      try {
        for(const change of [move(id,1,at(17)),cancel(id,1)]) {
          await refused(change,'transaction_unavailable');assert.deepEqual(state(id),original);await occupied(at(16));
        }
      } finally { sql(`drop trigger fixture_abort_change on ${schema}${table};drop function ${schema}fixture_abort_change()`); }
    }
    await saved(move(id,1,at(17)));await book(at(16));
  });

  await test('fresh configuration, enabled dependencies and independent cancellation',async()=>{
    const id=await book(at(18)), m=move(id,1,at(19));
    const set=(table,column,where,value)=>sql(`update ${schema}${table} set ${column}=${value} where tenant_id='${target}' and ${where}`);
    const offered=await ok(await rpc(token,'read_service_day',{target,service,practitioner:a,location:site,
      on_date:'2026-11-19',mode:'NAMED'}));
    assert.equal(offered.eligible,true);
    set('services','status',`id='${service}'`,"'INACTIVE'");await refused(m,'ineligible');
    set('services','status',`id='${service}'`,"'ACTIVE'");
    for(const [table,column,where] of [['operator_booking_locations','capacity_required',`location_id='${site}'`],
      ['operator_booking_services','resources_required',`service_id='${service}'`],
      ['operator_booking_policies','external_busy_required',`staff_id='${a}'`]]) {
      set(table,column,where,true);await refused(m,'required_source_unavailable');set(table,column,where,false);
    }
    set('operator_booking_policies','external_busy_required',`staff_id='${a}'`,true);
    try {await saved(cancel(id,1));} finally {set('operator_booking_policies','external_busy_required',`staff_id='${a}'`,false);}
    await book(at(18));
  });

  await test('bounded two-practitioner move timings',async()=>{
    const id=await book(at(20)), timings=[];
    for(let i=0;i<6;i++) {
      const begin=performance.now();
      await saved(move(id,i+1,at(20,9+(i+1)%2),{selection:'NO_PREFERENCE',practitioner:null}));
      timings.push(Math.round(performance.now()-begin));
    }
    console.log('Six sequential No Preference moves, loopback OAuth/PostgREST milliseconds:',timings);
  });

  await test('read and operation authorisation, cross-tenant subjects, revoked access and restricted grants',async()=>{
    const id=await book(at(21));
    const other=await newUser(), foreignToken=await authorize(client,other.token);
    const foreign=await createBusiness(foreignToken,'UTC');
    await refused(move(id,1,at(22)),'unauthorized',foreignToken);
    await refused({...cancel(id,1),args:{...identity(id,1),target:foreign.target,reason:'OTHER'}},'unauthorized');
    assert.equal((await read(id,foreignToken)).status,403);
    // A valid operator of another ACTIVE tenant gets the same result for this real ID and a missing ID.
    sql(`begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='${foreign.target}';
      insert into ${schema}operator_booking_gates(tenant_id) values('${foreign.target}');commit;`);
    for(const booking of [id,key()]) {
      const foreignCancel=cancel(booking,1);foreignCancel.args.target=foreign.target;
      await refused(foreignCancel,'subject_unavailable',foreignToken);
      const response=await rpc(foreignToken,'operator_appointment',{target:foreign.target,booking});
      assert.equal((await response.json()).message,'subject_unavailable');
    }
    const absent=await read(key());assert.equal((await absent.json()).message,'subject_unavailable');
    await refused(move(id,1,at(22),{practitioner:foreign.practitioner}),'subject_unavailable');
    await refused(move(id,1,at(22)),'unauthorized',await authorize(await registerClient(),owner.token));
    const change=confirm(id,1,'PENDING');let rev=1;
    for (const role of [2,3,4]) {
      const user=await newUser(), membership=key(), credential=await authorize(client,user.token);
      sql(`begin isolation level serializable;insert into reserve.users(id) values('${uuid(user.id)}');
        insert into reserve.memberships(id,tenant_id,user_id,status) values('${membership}','${target}','${user.id}','ACTIVE');
        insert into reserve.membership_roles values('${membership}','10000000-0000-4000-8000-00000000000${role}');commit;`);
      if (role===4) {
        for(const cmd of [change,cancel(id,rev),move(id,rev,at(22)),transition(id,rev,'COMPLETED')]) await refused(cmd,'unauthorized',credential);
        assert.equal((await read(id,credential)).status,403);
      } else {
        const m=move(id,rev,at(21,8+role));await saved(m,credential);rev++;
        const second=await book(at(23,8+role));await saved(cancel(second,1),credential);
        sql(`begin isolation level serializable;update reserve.memberships set status='REVOKED' where id='${membership}';commit;`);
        await refused(m,'unauthorized',credential);
      }
    }
    const anonymous=await request('/rest/v1/rpc/reserve_cancel_operator_appointment',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(cancel(id,rev).args)});
    assert.equal(anonymous.status,401);
    assert.equal(sql(`select bool_or(has_any_column_privilege(r,'${schema}'||t,'UPDATE') or has_table_privilege(r,'${schema}'||t,'INSERT'))
      from unnest(array['anon','authenticated','service_role']) r cross join unnest(array['appointments','appointment_history','appointment_mutation_receipts','appointment_outbox']) t`),'f');
    assert.equal(sql(`select has_function_privilege('authenticated','reserve_internal.change_appointment(uuid,uuid,integer,uuid,text,uuid,uuid,bigint,text,uuid,text)','EXECUTE')`),'f');
    const fresh=await authorize(client,owner.token);
    await revokeSession(fresh);
    await refused(cancel(id,rev),'unauthorized',fresh);
    const committed=confirm(id,rev,'DECLINED'); await saved(committed);
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,{method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await refused(committed,'unauthorized');
  });
});
} finally { clock('clock_timestamp()'); }
