import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { readServiceDay } from '../../app/lib/practitioner-schedule.server.ts';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { submitOperatorBooking } from '../../app/lib/operator-booking.server.ts';
import { canonicalAppointmentOccupancy } from '../../app/lib/appointment-occupancy.server.ts';
import { unconnectedConstraints } from '../../app/lib/location-constraints.server.ts';
import { revalidateAvailability } from '../../app/lib/revalidate-availability.server.ts';
import { withBusiness } from './acceptance-fixture.mjs';
import { authorize, catalogueRecord, createBusiness, createPractitioner, fixtureClock, newUser, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const schema='reserve_internal.', minute=60000;
const tables=['appointments','booking_participants','appointment_history','operator_booking_requests','appointment_outbox'];
function commitClock(expression) {
  sql("create or replace function reserve_internal.operator_commit_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select "+expression+"$$");
}
try {
commitClock('reserve_internal.booking_evaluation_time()');
await withBusiness(async({target,token,client,owner,locations,services,addPerson,setZone,write})=>{
  const a=await addPerson(), b=await addPerson(), location=locations[0].id, service=services[0].id;
  const customer=randomUUID();
  const raw=(q,credential=token)=>rpc(credential,'create_operator_appointment',q);
  const send=(q,credential=token)=>submitOperatorBooking(args=>raw(args,credential),q);
  const at=(date,time='09:00')=>Date.parse(date+'T'+time+'Z');
  const proposal=(date,changes={})=>({target,location,service,start_ms:at(date),selection:'NAMED',practitioner:a,
    customer,request_key:randomUUID(),...changes});
  async function saved(q,credential) {
    const result=await send(q,credential); assert.equal(result.ok,true,JSON.stringify(result));
    assert.deepEqual(Object.keys(result.receipt).sort(),['appointment_id','booking_ref','staff_id','start_ms']);
    return result.receipt;
  }
  async function refused(q,reason,credential) {assert.deepEqual(await send(q,credential),{ok:false,reason});}
  function counts() {return tables.map(t=>Number(sql('select count(*) from '+schema+t+" where tenant_id='"+target+"'")));}
  const preview=async q=>revalidateAvailability({target,service:q.service,location:q.location,
    start:q.start_ms,on_date:new Date(q.start_ms).toISOString().slice(0,10),selection:q.selection==='NAMED'?
      {mode:'NAMED',practitioner:q.practitioner}:{mode:'NO_PREFERENCE'}},{
    named:args=>rpc(token,'read_service_day',args),aggregate:args=>rpc(token,'read_no_preference_day',args),
    grid:()=>({interval:15}),occupancy:canonicalAppointmentOccupancy(args=>rpc(token,'read_appointment_occupancy',args),60000),
    constraints:unconnectedConstraints});
  const active=()=>sql("begin isolation level serializable; update reserve.tenants set status='ACTIVE' where id='"+target+"'; commit;");
  await test('setup tenant and absent source authority fail closed; provisioned membership may commit',async()=>{
    const q=proposal('2026-11-01'); await refused(q,'unauthorized'); active();
    await refused(q,'required_source_unavailable');
    sql(`insert into ${schema}customers values('${customer}','${target}');
      insert into ${schema}operator_booking_gates(tenant_id) values('${target}');
      insert into ${schema}operator_booking_locations values('${target}','${location}',false,false);
      insert into ${schema}operator_booking_services values('${target}','${location}','${service}',false);
      insert into ${schema}operator_booking_policies values('${target}','${a}',15,false),('${target}','${b}',15,false)`);
    assert.equal((await saved(q)).staff_id,a); assert.deepEqual(counts(),[1,1,1,1,1]);
  });
  await test('parallel identical requests return one immutable creation result; changed input conflicts',async()=>{
    const q=proposal('2026-11-02'), before=counts(), receipts=await Promise.all([saved(q),saved(q),saved(q)]);
    assert.deepEqual(receipts[0],receipts[1]); assert.deepEqual(receipts[1],receipts[2]);
    assert.deepEqual(await saved(q),receipts[0]); await refused({...q,start_ms:q.start_ms+minute},'idempotency_conflict');
    assert.deepEqual(counts(),before.map(n=>n+1));
    const arow=JSON.parse(sql(`select to_json(a) from ${schema}appointments a where id='${receipts[0].appointment_id}'`));
    assert.deepEqual([arow.status,arow.confirmation,arow.booking_source,arow.action_source,arow.actor_user_id,arow.revision],
      ['SCHEDULED','NOT_REQUIRED','ADMIN','ADMIN',owner.id,1]);
    assert.equal(sql(`select participant_role from ${schema}booking_participants where appointment_id='${arow.id}' and customer_id='${customer}'`),'PRIMARY');
    assert.equal(sql(`select event_type||':'||processing_state from ${schema}appointment_outbox where appointment_id='${arow.id}'`),'appointment.created:PENDING');
  });
  await test('two and three simultaneous scarce-slot requests commit exactly one; adjacency and independent Staff work',async()=>{
    for(const [count,date] of [[2,'2026-11-03'],[3,'2026-11-04']]) {
      const q=proposal(date), before=counts(),results=await Promise.all(Array.from({length:count},()=>send({...q,request_key:randomUUID()})));
      assert.equal(results.filter(r=>r.ok).length,1,JSON.stringify(results));
      assert.ok(results.filter(r=>!r.ok).every(r=>r.reason==='capacity_conflict'));
      assert.deepEqual(counts(),before.map(n=>n+1));
      await saved({...q,start_ms:q.start_ms+30*minute}); await saved({...q,practitioner:b,request_key:randomUUID()});
    }
  });
  await test('No Preference reassigns the preview winner; named choice stays binding',async()=>{
    const q=proposal('2026-11-05',{selection:'NO_PREFERENCE',practitioner:null});
    assert.equal((await preview(q)).staffId,a);
    await saved({...q,selection:'NAMED',practitioner:a,request_key:randomUUID()});
    assert.equal((await saved(q)).staff_id,b);
    await refused({...q,request_key:randomUUID()},'capacity_conflict');
  });
  await test('both buffers and one-millisecond overlap enforce stored half-open bounds',async()=>{
    const q=proposal('2026-11-06'), first=await saved(q);
    sql(`update ${schema}appointments set start_ms=start_ms+1,revision=revision+1 where id='${first.appointment_id}'`);
    await refused({...q,start_ms:q.start_ms+30*minute,request_key:randomUUID()},'capacity_conflict');
    const day=proposal('2026-11-07'); await services[0].save({buffer_before_minutes:5,buffer_after_minutes:10});
    await saved(day); await services[0].save({buffer_before_minutes:0,buffer_after_minutes:0});
    for (const delta of [-30,30]) await refused({...day,start_ms:day.start_ms+delta*minute,request_key:randomUUID()},'capacity_conflict');
  });
  await test('lifecycle and all three eligibility links rechecked after preview',async()=>{
    const q=proposal('2026-11-08');
    const subjects=[['services',service],['staff_members',a],['locations',location]];
    for (const [t,id] of subjects) {
      assert.equal((await preview(q)).ok,true); sql(`update ${schema}${t} set status='INACTIVE' where id='${id}'`);
      const response=await send(q); assert.equal(response.ok,false); assert.ok(['subject_unavailable','ineligible'].includes(response.reason));
      sql(`update ${schema}${t} set status='ACTIVE' where id='${id}'`);
    }
    for(const [kind,where] of [['STAFF_SERVICE',`staff_id='${a}' and service_id='${service}'`],
      ['STAFF_LOCATION',`staff_id='${a}' and location_id='${location}'`],['SERVICE_LOCATION',`service_id='${service}' and location_id='${location}'`]]) {
      const filter=`where tenant_id='${target}' and kind='${kind}' and ${where}`;
      assert.equal((await preview(q)).ok,true); sql(`update ${schema}eligibility_links set enabled=false ${filter}`);
      await refused(q,'ineligible'); sql(`update ${schema}eligibility_links set enabled=true ${filter}`);
    }
  });
  await test('commit snapshots updated catalogue values and preserves them through later changes',async()=>{
    const q=proposal('2026-11-09'); assert.equal((await preview(q)).serviceEnd,q.start_ms+30*minute);
    await services[0].save({duration_minutes:45,price_minor_units:2700,buffer_before_minutes:5,buffer_after_minutes:10});
    const receipt=await saved(q);
    await services[0].save({duration_minutes:30,price_minor_units:5000,buffer_before_minutes:0,buffer_after_minutes:0});
    const hist=JSON.parse(sql(`select new_snapshot from ${schema}appointment_history where appointment_id='${receipt.appointment_id}'`));
    assert.deepEqual([hist.duration_minutes,hist.price_minor_units,hist.currency,hist.buffer_before_minutes,hist.buffer_after_minutes,
      hist.service_end_ms,hist.grid_minutes],[45,2700,'ZAR',5,10,q.start_ms+45*minute,15]);
  });
  await test('fresh DB clock, notice, reduced horizon, grid and closed periods govern commit',async()=>{
    const q=proposal('2026-11-10'); assert.equal((await preview(q)).ok,true);
    fixtureClock('2026-11-10T08:59:30Z');
    await services[0].save({min_notice_minutes:1}); await refused(q,'booking_window');
    await services[0].save({min_notice_minutes:null}); fixtureClock('2026-03-01T00:00Z');
    await services[0].save({max_advance_days:1}); await refused(q,'booking_window');
    await services[0].save({max_advance_days:null});
    commitClock("'2026-11-10T09:00:00.001Z'::timestamptz");
    try { await refused(q,'booking_window'); } finally { commitClock('reserve_internal.booking_evaluation_time()'); }
    const offered={...q,start_ms:q.start_ms+15*minute};
    assert.equal((await preview(offered)).ok,true);
    const gridFilter=" where tenant_id='"+target+"' and staff_id='"+a+"'";
    sql("update "+schema+"operator_booking_policies set grid_minutes=20"+gridFilter);
    await refused(offered,'unavailable_start');
    sql("update "+schema+"operator_booking_policies set grid_minutes=15"+gridFilter);
    await refused({...q,start_ms:q.start_ms+minute},'unavailable_start');
    await refused({...q,start_ms:at('2026-11-10','12:00')},'unavailable_start');
  });
  await test('new absence, closure and cancelled positive availability invalidate an offered start',async()=>{
    const q=proposal('2026-11-11');
    for (const subject of [{practitioner:a,location:null},{practitioner:null,location}]) {
      assert.equal((await preview(q)).ok,true);
      const change={...subject,entry:randomUUID(),on_date:'2026-11-11',opens:null,closes:null};
      await write('save_dated_exception',{...change,expected:0,cancel:false});
      await refused(q,'unavailable_start'); await write('save_dated_exception',{...change,expected:1,cancel:true});
    }
    const extra={entry:randomUUID(),practitioner:a,on_date:'2026-11-11',opens:720,closes:780};
    await write('save_extra_availability',{...extra,expected:0,cancel:false});
    const lunch={...q,start_ms:at('2026-11-11','12:00')};
    assert.equal((await preview(lunch)).ok,true); await saved({...lunch,request_key:randomUUID(),start_ms:lunch.start_ms+30*minute});
    await write('save_extra_availability',{...extra,opens:null,closes:null,expected:1,cancel:true});
    await refused(lunch,'unavailable_start');
  });
  await test('required external, Location and Resource sources block only their authorised scopes',async()=>{
    const q=proposal('2026-11-12');
    for(const [t,column,scope] of [['policies','external_busy_required',`staff_id='${a}'`],
      ['locations','hours_required',`location_id='${location}'`],['locations','capacity_required',`location_id='${location}'`],
      ['services','resources_required',`service_id='${service}'`]]) {
      const change=`update ${schema}operator_booking_${t} set ${column}=`, filter=` where tenant_id='${target}' and ${scope}`;
      sql(change+'true'+filter); await refused(q,'required_source_unavailable');
      if(t==='policies') assert.equal((await saved({...q,selection:'NO_PREFERENCE',practitioner:null,request_key:randomUUID()})).staff_id,b);
      sql(change+'false'+filter);
    }
  });
  await test('late Participant FK and outbox failure each roll back all five records; identical key recovers',async()=>{
    for(const [index,t] of ['booking_participants','appointment_outbox'].entries()){
      const q=proposal('2026-11-'+(13+index)),before=counts();
      const body=t==='booking_participants'?'new.customer_id:=gen_random_uuid(); return new;':"raise exception 'synthetic private failure';";
      sql(`create function ${schema}fixture_reject_booking() returns trigger language plpgsql as $$begin ${body} end$$;
        create trigger fixture_reject_booking before insert on ${schema}${t} for each row execute function ${schema}fixture_reject_booking()`);
      try {await refused(q,'transaction_unavailable');assert.deepEqual(counts(),before);}
      finally {sql(`drop trigger fixture_reject_booking on ${schema}${t};drop function ${schema}fixture_reject_booking()`);}
      await saved(q);assert.deepEqual(counts(),before.map(n=>n+1));
    }
  });
  await test('a booking waits on an in-flight policy change then revalidates against its committed revision',async()=>{
    const q=proposal('2026-11-16'),before=counts();
    assert.equal((await preview(q)).ok,true);
    const child=spawn('docker',['exec','-i','supabase_db_reserve_m32_local','psql','-XAtq','-v','ON_ERROR_STOP=1','-U','postgres'],
      {stdio:['pipe','pipe','inherit']});
    const closed=once(child,'close');
    try {
      const ready=once(child.stdout,'data');
      child.stdin.write("set application_name='m42_config_fixture';begin;update "+schema+"services set status='INACTIVE' where id='"+service+"';\n\\echo ready\n");
      assert.match(String(await Promise.race([ready,closed])),/ready/);
      const booking=send(q);
      let waiting=false;
      try {
        for(let i=0;i<30 && !waiting;i++) {
          await delay(40);
          waiting=sql("select exists(select from pg_stat_activity waiter join pg_stat_activity holder on holder.pid=any(pg_blocking_pids(waiter.pid)) where holder.application_name='m42_config_fixture')")==='t';
        }
      } finally {child.stdin.end('commit;\n');}
      assert.equal(waiting,true);assert.deepEqual(await booking,{ok:false,reason:'ineligible'});
      assert.deepEqual(counts(),before);
    } finally {
      if (!child.stdin.writableEnded) child.stdin.end('rollback;\n');
      await closed;
      sql("update "+schema+"services set status='ACTIVE' where id='"+service+"'");
    }
  });
  await test('commit minute predicate agrees with M3 across spring gap, autumn fold, split shifts and midnight',async()=>{
    // A dated grant created before the first recurring schedule retains its original zone.
    const oldGrantStaff=await createPractitioner(token,target,'Grant before recurring schedule');
    sql("update "+schema+"staff_members set public_visible=true where id='"+oldGrantStaff+"'");
    for (const [kind,service_id,location_id] of [['STAFF_SERVICE',service,null],['STAFF_LOCATION',null,location]]) {
      const link=catalogueRecord(token,target,'eligibility','link',{kind,staff_id:oldGrantStaff,service_id,location_id,enabled:true,
        online_bookable_override:null,duration_override_minutes:null,buffer_before_override_minutes:null,buffer_after_override_minutes:null,
        price_override_minor_units:null});
      await link.save();
    }
    await write('save_extra_availability',{entry:randomUUID(),practitioner:oldGrantStaff,on_date:'2026-11-18',
      opens:847,closes:967,expected:0,cancel:false});

    await setZone('America/New_York');
    await write('save_practitioner_schedule',{practitioner:oldGrantStaff,expected:0,week:Array.from({length:7},()=>[])});
    sql("insert into "+schema+"operator_booking_policies values('"+target+"','"+oldGrantStaff+"',15,false)");
    const grant=proposal('2026-11-18',{practitioner:oldGrantStaff,start_ms:at('2026-11-18','14:22')});
    assert.equal((await preview(grant)).ok,true);await saved(grant);
    await refused({...grant,start_ms:grant.start_ms+minute,request_key:randomUUID()},'unavailable_start');
    const ny=await addPerson();
    for (const [date,start,end] of [['2026-03-08','05:00','04:00'],['2026-11-01','04:00','05:00']]) {
      const key={target,service,location,practitioner:ny,mode:'NAMED',on_date:date};
      const source=await rpc(token,'read_service_day',key);assert.ok(source.ok);const d=await source.json();
      const read=await readServiceDay(async()=>globalThis.Response.json(d),key,{interval:15});
      const from=at(date,start),until=at(date,end)+86400000;
      const parts=new Intl.DateTimeFormat('en-GB',{timeZone:d.timezone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
      const expected=[];
      for(let stamp=from;stamp<until;stamp+=15*minute) {
        const [h,m]=parts.format(stamp).split(':').map(Number);
        const decision=read.check(h*60+m);expected.push(decision.ok && decision.start===stamp);
      }
      const actual=JSON.parse(sql("select json_agg("+schema+"booking_minute_reason('"+JSON.stringify(d).replaceAll("'","''")+
        "'::jsonb,t,15) is null order by t) from generate_series("+from+"::bigint,"+(until-1)+"::bigint,900000) t"));
      assert.deepEqual(actual,expected);
    }
  });

  await test('actor, customer, operational role, grants and every tenant subject are independently checked',async()=>{
    const q=proposal('2026-11-15'), outsider=await newUser(),otherToken=await authorize(client,outsider.token);
    const foreign=await createBusiness(otherToken,'UTC'), foreignCustomer=randomUUID();
    const otherLocation=(await rpc(otherToken,'save_tenant_location',{target:foreign.target,location:null,expected:0,
      attributes:{name:'Other location',kind:'PHYSICAL',description:null,timezone_override:'UTC',public_visible:true,sort_order:0,status:'ACTIVE'}}));
    assert.ok(otherLocation.ok);const foreignLocation=uuid((await otherLocation.json()).location_id);
    const otherService=await rpc(otherToken,'save_tenant_service',{target:foreign.target,service:null,expected:0,attributes:{
      name:'Other service',description:null,category:null,duration_minutes:30,price_minor_units:null,currency_override:null,price_display:'HIDDEN',
      buffer_before_minutes:0,buffer_after_minutes:0,min_notice_minutes:null,max_advance_days:null,online_bookable:true,public_visible:true,sort_order:0,status:'ACTIVE'}});
    assert.ok(otherService.ok);const foreignService=uuid((await otherService.json()).service_id);
    sql(`insert into ${schema}customers values('${foreignCustomer}','${foreign.target}')`);
    for(const patch of [{customer:foreignCustomer},{customer:randomUUID()},{practitioner:foreign.practitioner},
      {service:foreignService},{location:foreignLocation}]) await refused({...q,...patch},'subject_unavailable');
    await refused(q,'unauthorized',await authorize(await registerClient(),owner.token));
    await refused(q,'unauthorized',otherToken);await refused(q,'unauthorized',owner.token);
    assert.equal((await raw({...q,actor:outsider.id,booking_source:'IMPORT'})).status,404);
    assert.equal((await request('/rest/v1/rpc/reserve_create_operator_appointment',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify(q)})).status,401);
    for (const role of [2,3,4]) {
      const user=await newUser(),membership=randomUUID(),credential=await authorize(client,user.token);
      sql(`begin isolation level serializable;insert into reserve.users(id) values('${uuid(user.id)}');
        insert into reserve.memberships(id,tenant_id,user_id,status) values('${membership}','${target}','${user.id}','ACTIVE');
        insert into reserve.membership_roles values('${membership}','10000000-0000-4000-8000-00000000000${role}');commit;`);
      if(role===4) await refused(q,'unauthorized',credential);
      else {
        await saved({...q,start_ms:q.start_ms+role*30*minute},credential);
        await refused({...q,target:foreign.target},'unauthorized',credential);
        sql(`begin isolation level serializable;update reserve.memberships set status='REVOKED' where id='${membership}';commit;`);
        await refused(q,'unauthorized',credential);
      }
    }
    assert.equal(sql(`select bool_or(has_table_privilege(r,'reserve_internal.'||t,p)) from unnest(array['anon','authenticated','service_role']) r
      cross join unnest(array['customers','booking_participants','appointments','appointment_outbox','operator_booking_requests','operator_booking_policies']) t
      cross join unnest(array['SELECT','INSERT','UPDATE','DELETE']) p`),'f');
    const roles=sql("select bool_or(rolcanlogin or rolbypassrls or rolsuper) from pg_roles where rolname in ('reserve_booking_executor','reserve_booking_fence_executor')");
    assert.equal(roles,'f');
    assert.equal(sql("select has_table_privilege('reserve_booking_executor','reserve_internal.appointments','UPDATE') or "+
      "has_table_privilege('reserve_booking_executor','reserve_internal.customers','INSERT')"),'f');
    const fn='reserve_internal.create_operator_appointment(uuid,uuid,uuid,bigint,text,uuid,uuid,uuid)';
    assert.equal(sql(`select has_function_privilege('anon','${fn}','execute') or has_function_privilege('service_role','${fn}','execute')`),'f');
    const fresh=await authorize(client,owner.token);
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+fresh}})).ok);
    await refused(q,'unauthorized',fresh);
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,
      {method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await refused(q,'unauthorized');
  });
});
} finally { commitClock('clock_timestamp()'); }
