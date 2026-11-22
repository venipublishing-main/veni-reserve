import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readNoPreferenceDay } from '../../app/lib/no-preference.server.ts';
import { readAvailabilityDay, readServiceDay } from '../../app/lib/practitioner-schedule.server.ts';
import { authorize, fixtureClock, catalogueRecord, createBusiness, createPractitioner, newUser, ok, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const client = await registerClient(), owner = await newUser();
const token = await authorize(client,owner.token);
const {target,practitioner,member} = await createBusiness(token,'America/New_York');
const otherStaff = await createPractitioner(token,target,'Second practitioner');
const stranger = await newUser(), foreignToken = await authorize(client,stranger.token);
const other = await createBusiness(foreignToken);
const catalogue = (...args)=>catalogueRecord(token,target,...args);
const locationRow = catalogue('location','location',{name:'Synthetic office',kind:'PHYSICAL',description:null,
  timezone_override:'Africa/Johannesburg',public_visible:false,sort_order:0,status:'ACTIVE'});
const offering = catalogue('service','service',{name:'Synthetic service',description:null,category:null,duration_minutes:20,
  price_minor_units:null,currency_override:null,price_display:'HIDDEN',buffer_before_minutes:0,buffer_after_minutes:0,
  min_notice_minutes:null,max_advance_days:null,online_bookable:true,public_visible:false,status:'ACTIVE',sort_order:0});
await locationRow.save(); await offering.save();
const location = locationRow.id, service = offering.id;
function link(kind,staff_id,service_id,location_id) {
  return catalogue('eligibility','link',{kind,staff_id,service_id,location_id,enabled:true,online_bookable_override:null,
    duration_override_minutes:null,price_override_minor_units:null,buffer_before_override_minutes:null,buffer_after_override_minutes:null});
}
const staffService = link('STAFF_SERVICE',practitioner,service,null);
const staffLocation = link('STAFF_LOCATION',practitioner,null,location);
const serviceLocation = link('SERVICE_LOCATION',null,service,location);
for (const pair of [staffService,staffLocation,serviceLocation]) await pair.save();

const saturday = '2026-11-28';
const key = {target,practitioner,location,on_date:saturday};
const rules = {interval:20,earliest:0,occupied:[],durationMinutes:20,bufferBeforeMinutes:0,bufferAfterMinutes:0};
const day = (q=key,context=rules)=>readAvailabilityDay(args=>rpc(token,'read_availability_day',args),q,context);
const aggregate = (date=saturday)=>readNoPreferenceDay(args=>rpc(token,'read_no_preference_day',args),
  {target,service,location,on_date:date},()=>rules);
const extra = (fields={})=>({target,entry:randomUUID(),practitioner,on_date:saturday,opens:540,closes:600,expected:0,cancel:false,...fields});
const save = (args,credential=token)=>rpc(credential,'save_extra_availability',args);
const negative = (args)=>rpc(token,'save_dated_exception',args);
const revoke = (args,expected=1)=>({...args,expected,opens:null,closes:null,cancel:true});
async function role(n) {
  const user=await newUser(), membership=randomUUID();
  sql(`begin isolation level serializable; insert into reserve.users(id) values ('${uuid(user.id)}');
    insert into reserve.memberships(id,tenant_id,user_id,status) values ('${membership}','${target}','${user.id}','ACTIVE');
    insert into reserve.membership_roles(membership_id,role_id) values ('${membership}','10000000-0000-4000-8000-00000000000${n}'); commit;`);
  return {credential:await authorize(client,user.token),membership,id:user.id};
}
const admin=await role(2), reception=await role(3), staff=await role(4);
async function denied(response) {
  assert.equal(response.status,403);
  assert.equal((await response.json()).code,'42501');
}
const initial = extra();
try {
  await test('unprovisioned client cannot add working coverage',async()=>{
    await denied(await save(initial));
  });
  sql(`create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean
    language sql stable security invoker set search_path='' as $$select client='${uuid(client.client_id)}'::uuid$$`);
  fixtureClock('2026-03-01T00:00:00Z');
  await ok(await rpc(token,'save_booking_defaults',{target,expected:1,notice:0,horizon:3650}));
  await test('admin opens only the selected Saturday; the persisted weekly schedule stays closed',async()=>{
    assert.deepEqual((await day()).list(),[]);
    assert.equal((await ok(await save(initial,admin.credential))).revision,1);
    assert.deepEqual((await day()).list(),[540,560,580]);
    const recurring=await ok(await rpc(token,'read_practitioner_schedule',{target,practitioner}));
    assert.equal(recurring.revision,0); assert.deepEqual(recurring.week,[[],[],[],[],[],[],[]]);
    assert.deepEqual((await day({...key,on_date:'2026-12-05'})).list(),[]);
    const projected=await ok(await rpc(reception.credential,'read_availability_day',key));
    assert.deepEqual(projected.exclusions,[]); assert.equal(projected.extra_periods[0].exception_id,initial.entry);
  });
  await test('No Preference uses extra-only hours across timezones and structural gates still apply',async()=>{
    const instant=Date.parse('2026-11-28T14:00Z');
    const slots=(await aggregate()).list();
    assert.deepEqual(slots.map(s=>s.start),[instant,instant+1200000,instant+2400000]);
    assert.ok(slots.every(s=>s.staffId===practitioner));
    const named=await readServiceDay(args=>rpc(token,'read_service_day',args),{...key,service,mode:'NAMED'},rules);
    assert.equal(named.reason,'practitioner_hidden');
    await staffService.save({online_bookable_override:true}); await offering.save({online_bookable:false});
    assert.equal((await aggregate()).check(instant).reason,'no_eligible_practitioners');
    await offering.save({online_bookable:true}); await staffLocation.save({enabled:false});
    assert.equal((await aggregate()).candidateCount,0);
    await staffLocation.save({enabled:true});
  });
  await test('overlapping positive-only practitioners yield one provisional winner per absolute start',async()=>{
    const otherLink=link('STAFF_SERVICE',otherStaff,service,null);
    await otherLink.save(); await link('STAFF_LOCATION',otherStaff,null,location).save();
    const opening=extra({practitioner:otherStaff}); await ok(await save(opening));
    const d=await aggregate(), winner=[practitioner,otherStaff].sort()[0];
    assert.equal(d.candidateCount,2); assert.equal(d.list().length,3);
    assert.ok(d.list().every(s=>s.staffId===winner && d.check(s.start).staffId===winner));
    await ok(await save(revoke(opening))); await otherLink.save({enabled:false});
  });
  await test('negative RPC remains compatible and negatives win over extra coverage',async()=>{
    const absence={...extra({opens:540,closes:560}),location:null};
    const closure={...extra({opens:960,closes:1000}),practitioner:null,location}; // 16:00 Johannesburg = 09:00 New York
    await ok(await negative(closure)); await ok(await negative(absence));
    let d=await day(); assert.equal(d.check(540).reason,'practitioner_absent'); assert.equal(d.check(560).reason,'location_closed');
    await ok(await negative(revoke(absence)));
    assert.equal((await day()).check(540).reason,'location_closed');
    await ok(await negative(revoke(closure))); d=await day(); assert.deepEqual(d.list(),[540,560,580]);
  });
  await test('types, practitioner and date are immutable; location extras and malformed endpoints are denied',async()=>{
    for(const patch of [{practitioner:otherStaff},{on_date:'2026-11-29'}]) {
      assert.equal((await save({...initial,...patch,expected:1})).status,400);
    }
    assert.equal((await negative({...initial,location:null,expected:1})).status,400);
    const neg={...extra(),location:null}; await ok(await negative(neg));
    assert.equal((await save({...initial,entry:neg.entry,expected:1})).status,400);
    await ok(await negative(revoke(neg)));
    assert.equal((await save({...extra(),location})).status,404);
    for (const patch of [{practitioner:null},{opens:null},{closes:null},{opens:0,closes:0},{opens:-1},
      {closes:1441},{opens:1300,closes:60},{opens:0.5}]) assert.equal((await save(extra(patch))).status,400);
    const midnight=extra({opens:0,closes:20}); await ok(await save(midnight));
    assert.ok((await day()).check(0).ok); await ok(await save(revoke(midnight)));
  });
  await test('concurrent edits, terminal cancellation and immutable actor-attributed history',async()=>{
    const replies=await Promise.all([save({...initial,opens:560,expected:1}),save({...initial,opens:570,expected:1})]);
    assert.deepEqual(replies.map(r=>r.status).sort(),[200,409]);
    assert.equal((await save({...initial,expected:1})).status,409);
    await ok(await save(revoke(initial,2)));
    assert.deepEqual((await day()).list(),[]); assert.equal((await save({...initial,expected:3})).status,409);
    const table='reserve_internal.availability_exception_revisions';
    const rows=JSON.parse(sql(`select json_agg(r order by revision) from ${table} r where tenant_id='${target}' and exception_id='${uuid(initial.entry)}'`));
    assert.deepEqual(rows.map(r=>[r.revision,r.effect,r.cancelled]),[[1,'extra',false],[2,'extra',false],[3,'extra',true]]);
    assert.deepEqual([rows[0].actor_user_id,rows[0].actor_membership_id],[admin.id,admin.membership]);
    assert.deepEqual([rows[2].actor_user_id,rows[2].actor_membership_id],[owner.id,member]);
    assert.equal(rows[2].blocked,rows[1].blocked);
    assert.throws(()=>sql('begin; delete from '+table+' where false; rollback;'));
  });
  await test('extra DST ranges never widen; real full days span 23 and 25 hours',async()=>{
    for(const [date,hours,bad] of [['2026-03-08',23,135],['2026-11-01',25,90]]) {
      for(const [opens,closes] of [[bad,210],[45,bad]]) assert.equal((await save(extra({on_date:date,opens,closes}))).status,400);
      const all=extra({on_date:date,opens:null,closes:null}); await ok(await save(all));
      const q={...key,on_date:date};
      const result=await ok(await rpc(token,'read_availability_day',q));
      const [p]=result.extra_periods; assert.equal(p.end-p.start,hours*3600000);
      assert.deepEqual([p.opens,p.closes],[0,1440]);
      const d=await day(q); assert.equal(d.check(bad).reason,'invalid_local_time'); assert.ok(d.check(600).ok);
      if(hours===25) {
        const multi=await aggregate(date);
        for(const t of ['2026-11-01T05:20Z','2026-11-01T06:20Z']) {
          assert.equal(multi.check(Date.parse(t)).reason,'invalid_local_time');
          assert.ok(multi.list().every(slot=>slot.start!==Date.parse(t)));
        }
      }
    }
  });
  await test('positive creation zone and grid survive a later business timezone change and revision',async()=>{
    const dated=extra({on_date:'2026-11-24',opens:1205,closes:1285}); // Tuesday 20:05 in NY
    await ok(await save(dated));
    await ok(await rpc(token,'save_tenant_business_settings',{target,expected_revision:2,display_name:'Synthetic business',
      timezone:'Africa/Johannesburg',default_locale:'en-ZA',default_currency:'ZAR',staff_member_singular:null,staff_member_plural:null}));
    await ok(await save({...dated,expected:1,closes:1265}));
    const q={...key,on_date:'2026-11-25'};
    const result=await ok(await rpc(token,'read_availability_day',q));
    assert.equal(result.timezone,'Africa/Johannesburg'); assert.equal(result.extra_periods[0].timezone,'America/New_York');
    assert.deepEqual((await day(q)).list(),[185,205,225]); // Wednesday 03:05–04:05
    assert.equal((await day(q)).check(200).reason,'off_grid');
    assert.deepEqual((await aggregate(q.on_date)).list().map(s=>s.start),
      ['01:05','01:25','01:45'].map(t=>Date.parse(q.on_date+'T'+t+'Z')));
  });
  await test('Owner extends a shift while duplicate openings preserve independent grids and a real gap',async()=>{
    const monday='2026-11-30', q={...key,on_date:monday};
    await ok(await rpc(token,'save_practitioner_schedule',{target,practitioner,expected:0,
      week:[[],[{opens:540,closes:600}],[],[],[],[],[]]}));
    const early=extra({on_date:monday,opens:505,closes:540}), late=extra({on_date:monday,opens:600,closes:655});
    for(const entry of [late,early,{...early,entry:randomUUID()}]) await ok(await save(entry));
    const d=await day(q,{...rules,durationMinutes:30,bufferBeforeMinutes:5,bufferAfterMinutes:5});
    assert.deepEqual(d.list(),[525,540,560,580,600,620]);
    assert.equal(d.check(545).reason,'off_grid');
    await ok(await save({...late,expected:1,opens:601}));
    assert.equal((await day(q,{...rules,durationMinutes:30})).check(580).reason,'outside_staff_hours');
  });
  await test('RBAC, cross-tenant and OAuth boundaries cover extra reads and writes',async()=>{
    const anonymous=await request('/rest/v1/rpc/reserve_save_extra_availability',{method:'POST',
      headers:{'Content-Type':'application/json'},body:JSON.stringify(extra())});
    assert.equal(anonymous.status,401);
    assert.equal(sql("select has_function_privilege('authenticated','reserve_internal.append_exception_revision(uuid,uuid,uuid,uuid,date,integer,integer,integer,boolean,text)','execute')"),'f');
    for (const credential of [reception.credential,staff.credential,foreignToken,owner.token]) await denied(await save(extra(),credential));
    for (const credential of [staff.credential,foreignToken,owner.token]) await denied(await rpc(credential,'read_availability_day',key));
    await denied(await save(extra({target:other.target}))); await denied(await save(extra({practitioner:other.practitioner})));
    const sibling=await authorize(await registerClient(),owner.token); await denied(await save(extra(),sibling));
    await denied(await rpc(sibling,'read_availability_day',key));
    sql(`begin isolation level serializable; update reserve.memberships set status='REVOKED' where id='${admin.membership}'; commit;`);
    await denied(await save(extra(),admin.credential)); await denied(await rpc(admin.credential,'read_availability_day',key));
    const second=await authorize(client,owner.token);
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+second}})).ok);
    await denied(await save(extra(),second)); await denied(await rpc(second,'read_availability_day',key));
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,
      {method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await denied(await save(extra())); await denied(await rpc(token,'read_availability_day',key));
  });
} finally {
  fixtureClock();
  sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select false$$");
}
