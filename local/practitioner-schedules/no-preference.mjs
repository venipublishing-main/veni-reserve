import { fixturePlan, fixtureSource } from "../../tests/fixtures/location-constraints.ts";
import { fixtureOccupancy } from "../../tests/fixtures/occupancy.ts";
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readNoPreferenceDay } from '../../app/lib/no-preference.server.ts';
import { authorize, fixtureClock, catalogueRecord, createBusiness, newUser, ok, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const client = await registerClient();
const owner = await newUser();
const token = await authorize(client,owner.token);
const {target} = await createBusiness(token,'UTC');
const catalogue = (...args) => catalogueRecord(token,target,...args);
const service = catalogue('service','service',{name:'Synthetic session',description:null,category:null,duration_minutes:30,
  price_minor_units:null,currency_override:null,price_display:'HIDDEN',buffer_before_minutes:0,buffer_after_minutes:0,
  min_notice_minutes:null,max_advance_days:null,public_visible:false,online_bookable:true,sort_order:0,status:'ACTIVE'});
const location = catalogue('location','location',{name:'Test location',kind:'PHYSICAL',description:null,timezone_override:'UTC',
  public_visible:false,sort_order:0,status:'ACTIVE'});
await service.save(); await location.save();
const key = {target, service:service.id, location:location.id, on_date:'2026-11-23'};
const context = () => ({earliest:0, interval:30, occupied:[]});
const raw = (query,credential=token) => rpc(credential,'read_no_preference_day',query);
const read = (query=key,policy=context) => readNoPreferenceDay(raw,query,policy);
const at = (value) => Date.parse('2026-11-23T'+value+':00Z');
async function denied(response) {
  assert.equal(response.status,403);
  assert.equal((await response.json()).code,'42501');
}
function link(kind,staff_id,service_id,location_id) {
  return catalogue('eligibility','link',{kind,staff_id,service_id,location_id,enabled:true,online_bookable_override:null,
    duration_override_minutes:null,price_override_minor_units:null,buffer_before_override_minutes:null,buffer_after_override_minutes:null});
}
async function person(name,sort_order) {
  const member = catalogue('staff','staff',{name,public_display_name:null,biography:null,status:'ACTIVE',public_visible:false,
    online_bookable:true,no_preference_eligible:true,sort_order});
  await member.save();
  const offering = link('STAFF_SERVICE',member.id,service.id,null);
  const site = link('STAFF_LOCATION',member.id,null,location.id);
  let revision = 0;
  async function hours(opens,closes) {
    const week = Array.from({length:7},()=>opens === null ? [] : [{opens,closes}]);
    const saved = await ok(await rpc(token,'save_practitioner_schedule',{target,practitioner:member.id,expected:revision,week}));
    revision = saved.revision;
  }
  return {id:member.id,member,offering,site,hours};
}
async function assignRole(role) {
  const user = await newUser(), membership = randomUUID();
  sql(`begin isolation level serializable; insert into reserve.users(id) values ('${uuid(user.id)}');
    insert into reserve.memberships(id,tenant_id,user_id,status) values ('${membership}','${target}','${user.id}','ACTIVE');
    insert into reserve.membership_roles(membership_id,role_id) values ('${membership}','10000000-0000-4000-8000-00000000000${role}'); commit;`);
  return {credential:await authorize(client,user.token),membership};
}
const a = await person('Alpha',10), b = await person('Beta',20);
const serviceLocation = link('SERVICE_LOCATION',null,service.id,location.id);
try {
  await test('empty client registry denies aggregate access before discovery',async()=>{
    await denied(await raw(key));
  });
  sql(`create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean
    language sql stable security invoker set search_path='' as $$select client='${uuid(client.client_id)}'::uuid$$`);
  fixtureClock('2026-03-01T00:00:00Z');
  await ok(await rpc(token,'save_booking_defaults',{target,expected:1,notice:0,horizon:3650}));

  await test('all three explicit links are required even for hidden participating staff',async()=>{
    await a.hours(540,660);
    await a.offering.save();
    assert.equal((await read()).check(at('09:00')).reason,'no_eligible_practitioners');
    await a.site.save(); assert.equal((await read()).candidateCount,0);
    await serviceLocation.save(); const day = await read();
    assert.equal(day.candidateCount,1);
    assert.deepEqual(day.list(),['09:00','09:30','10:00','10:30'].map(time=>({start:at(time),staffId:a.id})));
    for (const pair of [a.offering,a.site,serviceLocation]) {
      await pair.save({enabled:false}); assert.equal((await read()).candidateCount,0); await pair.save({enabled:true});
    }
  });
  await test('one absolute start wins across two pinned timezones, with explicit sort order then UUID',async()=>{
    await ok(await rpc(token,'save_tenant_business_settings',{target,expected_revision:2,display_name:'Synthetic business',
      timezone:'Africa/Johannesburg',default_locale:'en-ZA',default_currency:'ZAR',staff_member_singular:null,staff_member_plural:null}));
    await b.hours(660,780); await b.offering.save(); await b.site.save();
    let day = await read();
    assert.equal(day.candidateCount,2); assert.equal(day.list().length,4);
    assert.ok(day.list().every(slot=>slot.staffId===a.id));
    await b.member.save({sort_order:0}); assert.ok((await read()).list().every(slot=>slot.staffId===b.id));
    await b.member.save({sort_order:10});
    const expected = [a.id,b.id].sort()[0];
    day = await read(); assert.ok(day.list().every(slot=>slot.staffId===expected));
    const source = await ok(await raw(key));
    assert.equal(source.candidates.find(c=>c.staff_id===a.id).timezone,'UTC');
    assert.equal(source.candidates.find(c=>c.staff_id===b.id).timezone,'Africa/Johannesburg');
    source.candidates.reverse().forEach(c=>c.days.reverse());
    const shuffled = await readNoPreferenceDay(async()=>globalThis.Response.json(source),key,context);
    assert.deepEqual(shuffled.list(),day.list());
    assert.deepEqual(shuffled.check(at('09:00')),day.check(at('09:00')));
  });
  await test('trusted synthetic occupancy excludes only the affected practitioner across both zones',async()=>{
    const start=at('09:00'), end=at('09:30');
    const rows=[{staffId:a.id,start,end}];
    const evaluate=()=>readNoPreferenceDay(raw,key,context,fixtureOccupancy(target,rows,'external_calendar'));
    const one=await evaluate();
    assert.equal(one.check(start).staffId,b.id);
    assert.equal(one.list().find(slot=>slot.start===start).staffId,b.id);
    rows.push({staffId:b.id,start,end});
    const both=await evaluate(); assert.equal(both.check(start).reason,'busy');
    assert.ok(!both.list().some(slot=>slot.start===start));
    assert.equal(both.check(end).staffId,[a.id,b.id].sort()[0]);
    assert.equal((await raw({...key,occupied:[]})).status,404);
  });
  await test('eligible practitioners share an occupied Resource until a different assignment is verified',async()=>{
    const room=randomUUID(), second=randomUUID(), instant=at('09:00');
    for (const independent of [false,true]) {
      const registry=async q=>({...fixturePlan(q),requirements:[{assignments:{[a.id]:room,[b.id]:independent?second:room}}],
        resources:{[room]:fixtureSource(q,'resource_capacity',room,[{start:instant,end:at('09:30')}]),
          [second]:fixtureSource(q,'resource_capacity',second,[])}});
      const day=await readNoPreferenceDay(raw,key,context,undefined,registry);
      const result=day.check(instant);
      if (independent) assert.equal(result.staffId,b.id);
      else assert.equal(result.reason,'resource_busy');
      assert.equal(day.list().some(s=>s.start===instant),independent);
      assert.ok(day.check(at('09:30')).ok);
      assert.ok(!JSON.stringify(result).includes(room));
    }
  });
  await test('new rules, grids and differing shifts contribute independent starts',async()=>{
    await b.hours(675,795); // 09:15–11:15 UTC
    await b.offering.save({duration_override_minutes:45,buffer_before_override_minutes:15,buffer_after_override_minutes:15});
    const day = await read();
    assert.deepEqual(day.list().filter(slot=>slot.staffId===b.id).map(slot=>slot.start),[at('09:45'),at('10:15')]);
    assert.ok(day.check(at('09:00')).ok); assert.ok(day.check(at('09:45')).ok);
    await b.hours(660,780); await b.offering.save({duration_override_minutes:null,buffer_before_override_minutes:0,buffer_after_override_minutes:0});
  });
  await test('online gates, lifecycle and No Preference membership remain authoritative',async()=>{
    for (const change of [{status:'INACTIVE'},{online_bookable:false},{no_preference_eligible:false}]) {
      await a.member.save(change); assert.equal((await read()).candidateCount,1);
      await a.member.save({status:'ACTIVE',online_bookable:true,no_preference_eligible:true});
    }
    await a.offering.save({online_bookable_override:false}); assert.equal((await read()).candidateCount,1);
    await a.offering.save({online_bookable_override:true}); await service.save({online_bookable:false});
    assert.deepEqual((await read()).list(),[]); assert.equal((await read()).candidateCount,0);
    await service.save({online_bookable:true}); assert.equal((await read()).candidateCount,2);
  });
  await test('absences, supplied occupancy and closures explain exactly which candidates remain',async()=>{
    const absence = {target,entry:randomUUID(),practitioner:a.id,location:null,on_date:key.on_date,opens:null,closes:null};
    const closure = {...absence,entry:randomUUID(),practitioner:null,location:location.id};
    const write = (args,cancel) => rpc(token,'save_dated_exception',{...args,expected:cancel?1:0,cancel}).then(ok);
    await write(absence,false);
    const day = await read();
    assert.equal(day.check(at('09:00')).staffId,b.id);
    assert.equal(day.check(at('09:00')).candidates.find(c=>c.staffId===a.id).decision.reason,'practitioner_absent');
    const busy = {staffId:b.id,start:at('09:00'),end:at('10:00')};
    const constrained = await readNoPreferenceDay(raw,key,context,fixtureOccupancy(target,[busy]));
    assert.equal(constrained.check(at('09:00')).reason,'candidates_unavailable');
    assert.equal(constrained.check(at('09:00')).candidates.find(c=>c.staffId===b.id).decision.reason,'busy');
    assert.ok(constrained.check(at('10:00')).ok);
    await write(absence,true); await write(closure,false);
    const closed = await read();
    assert.deepEqual(closed.list(),[]); assert.equal(closed.check(at('09:00')).reason,'location_closed');
    await write(closure,true);
    await a.hours(null,null); await b.hours(null,null);
    assert.equal((await read()).check(at('09:00')).reason,'no_working_availability');
  });
  await test('location override spans two practitioner dates and preserves both absolute fall-back starts',async()=>{
    await location.save({timezone_override:'America/New_York'});
    await a.hours(0,1440); await b.hours(0,1440);
    for (const [date,start,end,hours] of [
      ['2026-11-01','2026-11-01T04:00Z','2026-11-02T05:00Z',25],
      ['2026-03-08','2026-03-08T05:00Z','2026-03-09T04:00Z',23],
    ]) {
      const query={...key,on_date:date}, day=await read(query);
      const times=day.list().map(s=>s.start);
      assert.equal(times.length,2*hours);
      assert.equal(times[0],Date.parse(start)); assert.equal(times.at(-1),Date.parse(end)-1800000);
      assert.equal(day.check(Date.parse(end)).reason,'invalid_local_time');
      assert.equal(day.timezone,'America/New_York');
      if(hours===25) {
        assert.ok(day.check(Date.parse('2026-11-01T05:30Z')).ok);
        assert.ok(day.check(Date.parse('2026-11-01T06:30Z')).ok);
      }
    }
    await location.save({timezone_override:null});
    assert.equal((await read()).timezone,'Africa/Johannesburg');
  });
  await test('another tenant, foreign keys, unapproved clients and an unrelated user cannot discover staff',async()=>{
    const stranger=await newUser(), otherToken=await authorize(client,stranger.token);
    await denied(await raw(key,otherToken));
    const anonymous = await request('/rest/v1/rpc/reserve_read_no_preference_day',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(key)
    });
    assert.equal(anonymous.status,401);
    const other=await createBusiness(otherToken);
    await denied(await raw({...key,target:other.target})); await denied(await raw({...key,target:other.target},otherToken));
    for(const field of ['service','location']) await denied(await raw({...key,[field]:randomUUID()}));
    for(const foreignToken of [owner.token,await authorize(await registerClient(),owner.token)]) await denied(await raw(key,foreignToken));
    assert.equal((await raw({...key,practitioners:[a.id]})).status,404);
  });
  await test('Reception can read; own-only Staff and revoked membership, session or consent are denied',async()=>{
    const reception=await assignRole(3), staff=await assignRole(4);
    assert.equal((await ok(await raw(key,reception.credential))).candidate_count,2);
    await denied(await raw(key,staff.credential));
    sql(`begin isolation level serializable; update reserve.memberships set status='REVOKED' where id='${reception.membership}'; commit;`);
    await denied(await raw(key,reception.credential));
    const second=await authorize(client,owner.token);
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+second}})).ok);
    await denied(await raw(key,second)); await ok(await raw(key));
    let resolutions=0;
    const observe=async()=>{resolutions++; throw new Error('Unexpected lookup');};
    for (const credential of [second,staff.credential,reception.credential]) {
      await assert.rejects(readNoPreferenceDay(q=>raw(q,credential),key,context,observe,observe),/403/);
    }
    assert.equal(resolutions,0);
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,
      {method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await denied(await raw(key));
  });
} finally {
  fixtureClock();
  sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select false$$");
}
