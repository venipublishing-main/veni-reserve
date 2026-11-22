import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { readServiceDay } from '../../app/lib/practitioner-schedule.server.ts';
import { readNoPreferenceDay } from '../../app/lib/no-preference.server.ts';
import { authorize, catalogueRecord, createBusiness, fixtureClock, newUser, ok, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const client = await registerClient(), owner = await newUser();
const token = await authorize(client, owner.token);
const { target, practitioner, member } = await createBusiness(token, 'Asia/Tokyo');
const catalogue = (...args) => catalogueRecord(token, target, ...args);
const service = catalogue('service', 'service', { name:'Synthetic consultation', description:null, category:null,
  duration_minutes:2, buffer_before_minutes:0, buffer_after_minutes:1, min_notice_minutes:null, max_advance_days:null,
  price_minor_units:null, currency_override:null, price_display:'HIDDEN', public_visible:true, online_bookable:true, sort_order:0, status:'ACTIVE' });
const location = catalogue('location', 'location', { name:'Synthetic office', kind:'PHYSICAL', description:null,
  timezone_override:'America/New_York', public_visible:false, sort_order:0, status:'ACTIVE' });
await service.save(); await location.save();
await catalogue('staff','staff',{ name:'Synthetic practitioner', public_display_name:null, biography:null,
  status:'ACTIVE', public_visible:true, online_bookable:true, no_preference_eligible:true, sort_order:0 }, practitioner,1).save();
for (const [kind,staff_id,service_id,location_id] of [['STAFF_SERVICE',practitioner,service.id,null],
  ['STAFF_LOCATION',practitioner,null,location.id],['SERVICE_LOCATION',null,service.id,location.id]]) {
  await catalogue('eligibility','link',{kind,staff_id,service_id,location_id,enabled:true,online_bookable_override:null,
    duration_override_minutes:null,buffer_before_override_minutes:null,buffer_after_override_minutes:null,price_override_minor_units:null}).save();
}
async function role(n) {
  const user=await newUser(), membership=randomUUID();
  sql(`begin isolation level serializable; insert into reserve.users(id) values ('${uuid(user.id)}');
    insert into reserve.memberships(id,tenant_id,user_id,status) values ('${membership}','${target}','${user.id}','ACTIVE');
    insert into reserve.membership_roles(membership_id,role_id) values ('${membership}','10000000-0000-4000-8000-00000000000${n}'); commit;`);
  return { credential:await authorize(client,user.token), user, membership };
}
const admin=await role(2), reception=await role(3), staff=await role(4);
const base={target,service:service.id,location:location.id};
// Tokyo local noon on the 8th corresponds to 22:00 on the 7th in New York.
const key={...base,practitioner,on_date:'2026-03-08',mode:'NAMED'};
const raw=(args=key,credential=token)=>rpc(credential,'read_service_day',args);
const falseClock={ interval:1, occupied:[], earliest:0, latest:Number.MAX_SAFE_INTEGER, now:0, minNoticeMinutes:0, maxAdvanceDays:3650 };
const named=(date=key.on_date,credential=token)=>readServiceDay(q=>raw(q,credential),{...key,on_date:date},falseClock);
const any=(date,credential=token)=>readNoPreferenceDay(q=>rpc(credential,'read_no_preference_day',q),
  {...base,on_date:date},()=>falseClock);
const defaults=(credential=token)=>rpc(credential,'read_booking_defaults',{target});
const write=(expected,notice,horizon,credential=token)=>rpc(credential,'save_booking_defaults',{target,expected,notice,horizon});
async function denied(response) {
  assert.equal(response.status,403);
  assert.equal((await response.json()).code,'42501');
}
const stamp='2026-03-08T03:00:00Z'; // Saturday 22:00 in New York; Sunday noon in Tokyo.
try {
  await test('an empty client registry denies administrative and scheduling operations',async()=>{
    await denied(await defaults()); await denied(await write(1,30,1)); await denied(await raw());
  });
  sql(`create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean
    language sql stable security invoker set search_path='' as $$select client='${uuid(client.client_id)}'::uuid$$`);
  const week=Array.from({length:7},()=>[{opens:0,closes:1440}]);
  await ok(await rpc(token,'save_practitioner_schedule',{target,practitioner,expected:0,week}));
  await test('existing profiles start unconfigured and the operational clock is real database time',async()=>{
    assert.deepEqual(await ok(await defaults()),{revision:1,min_notice_minutes:null,max_advance_days:null});
    const before=Number(sql('select floor(extract(epoch from statement_timestamp())*1000)'));
    const row=await ok(await raw());
    const after=Number(sql('select ceil(extract(epoch from statement_timestamp())*1000)'));
    assert.ok(row.booking_window.evaluated_at>=before && row.booking_window.evaluated_at<=after);
    const day=await named(); assert.equal(day.check(720).reason,'invalid_configuration'); assert.deepEqual(day.list(),[]);
  });
  fixtureClock(stamp);
  await test('concurrent edits share one M2 revision and append exactly one attributed journal entry',async()=>{
    const responses=await Promise.all([write(1,30,1,admin.credential),write(1,30,1,admin.credential)]);
    assert.deepEqual(responses.map(r=>r.status).sort(),[200,409]);
    assert.equal((await ok(await defaults())).revision,2);
    const audit=sql(`select actor_user_id,actor_membership_id,booking_defaults->>'min_notice_minutes',booking_defaults->>'max_advance_days'
      from reserve_internal.tenant_business_settings_changes where tenant_id='${target}' and revision=2`);
    assert.equal(audit,[admin.user.id,admin.membership,'30','1'].join('|'));
    const profile={target,expected_revision:1,display_name:'Edited business',timezone:'Asia/Tokyo',
      default_locale:'en-ZA',default_currency:'ZAR',staff_member_singular:null,staff_member_plural:null};
    assert.equal((await (await rpc(token,'save_tenant_business_settings',profile)).json()).error,'revision_conflict');
    assert.equal((await ok(await rpc(token,'save_tenant_business_settings',{...profile,expected_revision:2}))).revision,3);
    assert.deepEqual(await ok(await defaults()),{revision:3,min_notice_minutes:30,max_advance_days:1});
    assert.equal((await write(2,0,14)).status,409);
    for (const [notice,horizon] of [[-1,1],[525601,1],[0,0],[0,3651]]) assert.equal((await write(3,notice,horizon)).status,400);
    assert.equal((await ok(await defaults())).revision,3);
  });
  await test('independent inheritance, zero overrides, missing defaults and next-read changes',async()=>{
    const values=async()=>{ const {min_notice_minutes,max_advance_days}= (await ok(await raw())).booking_window;
      return [min_notice_minutes,max_advance_days]; };
    assert.deepEqual(await values(),[30,1]);
    await service.save({min_notice_minutes:0}); assert.deepEqual(await values(),[0,1]); assert.ok((await named()).check(720).ok);
    await service.save({min_notice_minutes:null,max_advance_days:5}); assert.deepEqual(await values(),[30,5]);
    await ok(await write(3,null,1)); assert.equal((await named()).check(720).reason,'invalid_configuration');
    await service.save({min_notice_minutes:0,max_advance_days:null}); assert.deepEqual(await values(),[0,1]);
    await ok(await write(4,15,null)); assert.equal((await named()).check(720).reason,'invalid_configuration');
    await service.save({max_advance_days:1}); assert.ok((await named()).check(720).ok);
    await service.save({min_notice_minutes:null,max_advance_days:null});
    await ok(await write(5,30,1));
  });
  await test('inclusive notice and final location-local minute govern both readers, including positive extra hours',async()=>{
    // Save a closed week: every accepted start below now comes exclusively from an M3.6 extra.
    await ok(await rpc(token,'save_practitioner_schedule',{target,practitioner,expected:1,week:week.map(()=>[])}));
    for (const on_date of ['2026-03-08','2026-03-09'])
      await ok(await rpc(token,'save_extra_availability',{target,entry:randomUUID(),practitioner,on_date,opens:710,closes:850,expected:0,cancel:false}));
    const day=await named(key.on_date,reception.credential), next=await named('2026-03-09');
    assert.equal(day.bookingWindow.timezone,'America/New_York');
    assert.equal(day.bookingWindow.earliest,Date.parse('2026-03-08T03:30Z'));
    assert.equal(day.bookingWindow.latest,Date.parse('2026-03-09T03:59Z'));
    assert.equal(day.check(749).reason,'inside_notice_period'); assert.ok(day.check(750).ok);
    assert.ok(next.check(779).ok); assert.ok(next.check(779).occupiedEnd>day.bookingWindow.latest);
    assert.equal(next.check(780).reason,'beyond_horizon');
    for (const [date,start,reason] of [
      ['2026-03-07','2026-03-08T03:29Z','inside_notice_period'],['2026-03-07','2026-03-08T03:30Z',null],
      ['2026-03-08','2026-03-09T03:59Z',null],['2026-03-09','2026-03-09T04:00Z','beyond_horizon']]) {
      const aggregate=await any(date,reception.credential), instant=Date.parse(start);
      const result=aggregate.check(instant); assert.equal(result.ok,!reason);
      if(reason) assert.equal(result.reason,reason); else assert.equal(result.staffId,practitioner);
      assert.equal(aggregate.list().some(slot=>slot.start===instant),!reason);
    }
    await service.save({min_notice_minutes:3000});
    assert.equal((await named()).check(750).reason,'inside_notice_period'); assert.deepEqual((await named()).list(),[]);
    await service.save({min_notice_minutes:null});
  });
  await test('fall-back, local midnight rollover and fractional-clock notice',async()=>{
    for(const [now,latest] of [['2026-11-01T03:59:59.999Z','2026-11-02T04:59Z'],
      ['2026-11-01T04:00:00Z','2026-11-03T04:59Z']]) {
      fixtureClock(now);
      assert.equal((await named()).bookingWindow.latest,Date.parse(latest));
    }
    fixtureClock('2026-03-08T03:00:00.001Z');
    assert.equal((await named()).check(750).reason,'inside_notice_period');
    assert.ok((await named()).check(751).ok);
  });
  await test('the horizon ends before both a skipped and a repeated location midnight',async()=>{
    // The Santiago spring transition jumps from 23:59 to 01:00; Havana repeats 00:00.
    for (const [zone,now,latest] of [
      ['America/Santiago','2026-09-04T16:00Z','2026-09-06T03:59Z'],
      ['America/Havana','2026-10-30T16:00Z','2026-11-01T03:59Z']]) {
      await location.save({timezone_override:zone});
      fixtureClock(now);
      assert.equal((await named()).bookingWindow.latest,Date.parse(latest));
    }
    await location.save({timezone_override:'America/New_York'});
  });
  await test('RPC contracts reject caller clocks and private timing helpers have no client grant',async()=>{
    for(const field of ['now','earliest','latest','notice','horizon','booking_window']) {
      assert.equal((await raw({...key,[field]:0})).status,404);
      assert.equal((await rpc(token,'read_no_preference_day',{...base,on_date:key.on_date,[field]:0})).status,404);
    }
    for(const fn of ['booking_window(timestamptz,text,integer,integer)','booking_evaluation_time()'])
      assert.equal(sql(`select has_function_privilege('authenticated','reserve_internal.${fn}','execute')`),'f');
  });
  await test('only live approved tenant administrators can manage defaults',async()=>{
    const outsider=await newUser(), outsiderToken=await authorize(client,outsider.token);
    const other=await createBusiness(outsiderToken);
    await denied(await rpc(token,'save_booking_defaults',{target:other.target,expected:1,notice:0,horizon:1}));
    for(const credential of [staff.credential,reception.credential,outsiderToken,owner.token,await authorize(await registerClient(),owner.token)]) {
      await denied(await defaults(credential)); await denied(await write(6,0,2,credential));
    }
    sql(`begin isolation level serializable; update reserve.memberships set status='REVOKED' where id='${admin.membership}'; commit;`);
    await denied(await write(6,0,2,admin.credential)); await denied(await raw(key,admin.credential));
    sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select false$$");
    await denied(await write(6,0,2)); await denied(await raw()); await denied(await defaults());
    sql(`create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean
      language sql stable security invoker set search_path='' as $$select client='${uuid(client.client_id)}'::uuid$$`);
    assert.equal((await ok(await defaults())).revision,6);
    const second=await authorize(client,owner.token);
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+second}})).ok);
    await denied(await write(6,0,2,second)); await denied(await raw(key,second));
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,
      {method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await denied(await write(6,0,2)); await denied(await raw());
    assert.equal(sql(`select count(*) from reserve_internal.tenant_business_settings_changes where tenant_id='${target}'
      and revision=1 and actor_membership_id='${member}'`),'1');
  });
} finally {
  fixtureClock();
  sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select false$$");
}
