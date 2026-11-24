import process from 'node:process';
import {dayReader} from '../published-catalogue/day-reader.mjs';
import {approve,decision} from '../published-catalogue/fixture.mjs';
import assert from 'node:assert/strict';
import console from 'node:console';
import { randomUUID } from 'node:crypto';
import { revalidateAvailability } from '../../app/lib/revalidate-availability.server.ts';
import { readServiceDay } from '../../app/lib/practitioner-schedule.server.ts';
import { canonicalAppointmentOccupancy } from '../../app/lib/appointment-occupancy.server.ts';
import { unconnectedConstraints } from '../../app/lib/location-constraints.server.ts';
import { catalogueRecord, createPractitioner, fixtureClock, ok, rpc, sql } from './fixture.mjs';
import { at, audit, committed, fixedCommitClock, minute, withEngine } from './engine-fixture.mjs';

const customerRead=process.argv.includes('--published')?dayReader(process.argv[2]):null;
const previousAdapter=customerRead?sql("select pg_get_functiondef('reserve_internal.account_publish_entitlement(uuid)'::regprocedure)"):null;
let publishedTenant;
try {
await fixedCommitClock(()=>withEngine(async e=>{
  let staff=await e.add(), zone='UTC', grid=15, checks=0;
  const {target,service,location,token}=e;
  const moving=committed(await e.create(e.proposal(Date.UTC(2026,5,1,9)))).appointment_id;
  let revision=1;
  const localDate=(stamp,tz)=>new Intl.DateTimeFormat('en-CA',{timeZone:tz,year:'numeric',month:'2-digit',day:'2-digit'}).format(stamp);
  async function check(label,start,expected,{occupied=false,mode='NAMED'}={}) {
    const args=e.proposal(start,mode==='NAMED'?staff:null);
    const named={target,service,location,practitioner:staff,on_date:localDate(start,zone),mode:'NAMED'};
    const d=await ok(await rpc(token,'read_service_day',named));
    const evaluator=await readServiceDay(async()=>globalThis.Response.json(d),named,{interval:grid});
    const wall=new Intl.DateTimeFormat('en-GB',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(start).split(':').map(Number);
    const minuteDecision=evaluator.check(wall[0]*60+wall[1]);
    const sqlMinute=sql(`select reserve_internal.booking_minute_reason('${JSON.stringify(d).replaceAll("'","''")}'::jsonb,${start},${grid}) is null`)==='t';
    assert.equal(sqlMinute,minuteDecision.ok && minuteDecision.start===start,label+' minute predicate');
    const preview=await revalidateAvailability({target,service,location,on_date:localDate(start,mode==='NAMED'?zone:'UTC'),start,
      selection:mode==='NAMED'?{mode,practitioner:staff}:{mode}},{
      named:q=>rpc(token,'read_service_day',q),aggregate:q=>rpc(token,'read_no_preference_day',q),grid:()=>({interval:grid}),
      occupancy:canonicalAppointmentOccupancy(q=>rpc(token,'read_appointment_occupancy',q),60_000),constraints:unconnectedConstraints});
    assert.equal(preview.ok,expected,label+' preview '+JSON.stringify(preview));
    if(!occupied) assert.equal(sqlMinute,expected,label+' scheduling eligibility');
    if(customerRead){
      sql(`update reserve_internal.staff_members set public_display_name='Parity tutor' where id='${staff}' and public_display_name is null`);
      publishedTenant=target;
      decision(target);
      const q={slug:'parity-studio',version:approve(target,'parity-studio'),service,location,
        automatic:mode==='NO_PREFERENCE',staff:mode==='NAMED'?staff:null};
      const published=await customerRead.read({q,date:localDate(start,'UTC')});
      assert.ok(published,label+' customer projection unavailable');
      assert.equal(published.starts.includes(start),expected,label+' customer projection');
    }
    const creation=await e.create(args);
    assert.equal(creation.ok,expected,label+' creation '+JSON.stringify(creation));
    if(expected) {
      assert.equal(creation.receipt.staff_id,preview.staffId);
      committed(await e.change(e.cancel(creation.receipt.appointment_id,1)));
    }
    const moved=await e.change(e.move(moving,revision,start,args.practitioner));
    assert.equal(moved.ok,expected,label+' move '+JSON.stringify(moved));
    if(expected) {
      revision++;
      const current=await e.read(moving);
      assert.equal(current.staff_id,preview.staffId);assert.equal(current.service_end_ms,preview.serviceEnd);
    }
    checks++;
  }

  await e.write('save_practitioner_schedule',{practitioner:staff,expected:1,
    week:Array.from({length:7},()=>[{opens:482,closes:700},{opens:782,closes:1020}])});
  grid=20;
  sql(`update reserve_internal.operator_booking_policies set grid_minutes=20 where tenant_id='${target}';
    update reserve_internal.eligibility_links set duration_override_minutes=40,buffer_before_override_minutes=5,buffer_after_override_minutes=10
    where tenant_id='${target}' and kind='STAFF_SERVICE' and staff_id='${staff}' and service_id='${service}'`);
  await check('opening buffer',at(1,8)+2*minute,false);
  await check('per-period grid',at(1,8)+22*minute,true);
  await check('off grid',at(1,9),false);
  await check('second anchor',at(2,13)+22*minute,true,{mode:'NO_PREFERENCE'});
  const blocked=at(3,8)+22*minute;
  committed(await e.create(e.proposal(blocked)));
  await check('canonical occupancy',blocked,false,{occupied:true,mode:'NO_PREFERENCE'});
  for(const scope of [{practitioner:staff,location:null},{practitioner:null,location}]) {
    const change={...scope,entry:randomUUID(),on_date:'2026-11-04',opens:null,closes:null};
    await e.write('save_dated_exception',{...change,expected:0,cancel:false});
    await check('dated exclusion',at(4,8)+22*minute,false);
    await e.write('save_dated_exception',{...change,expected:1,cancel:true});
  }
  const grant={entry:randomUUID(),practitioner:staff,on_date:'2026-11-05',opens:120,closes:245};
  await e.write('save_extra_availability',{...grant,expected:0,cancel:false});
  await check('positive grant anchor',at(5,2)+20*minute,true,{mode:'NO_PREFERENCE'});
  // The original UTC Location stays explicitly pinned when the business default changes.
  await e.setZone('America/New_York');
  const prior=staff;
  staff=await e.add();zone='America/New_York';grid=15;
  sql(`update reserve_internal.staff_members set status='INACTIVE' where id='${prior}'`);
  await check('spring crossing',Date.parse('2026-03-08T06:45Z'),false);
  await check('spring after gap',Date.parse('2026-03-08T07:00Z'),true);
  await check('autumn first fold',Date.parse('2026-11-01T05:15Z'),false);
  await check('autumn second fold',Date.parse('2026-11-01T06:15Z'),false,{mode:'NO_PREFERENCE'});
  await check('local midnight with UTC Location',Date.parse('2026-11-09T05:00Z'),true,{mode:'NO_PREFERENCE'});
  fixtureClock('2026-11-10T08:45:00Z');
  await e.services[0].save({min_notice_minutes:15,max_advance_days:1});
  await check('earliest equality',at(10),true);
  await check('before earliest',at(10)-15*minute,false);
  await check('after inclusive horizon',at(12,0),false);
  // Grid one plus a one-minute service admits the exact final permitted UTC minute.
  grid=1;
  sql(`update reserve_internal.operator_booking_policies set grid_minutes=1 where staff_id='${staff}'`);
  await e.services[0].save({duration_minutes:1});
  // The customer projection explicitly rejects dense full-day minute grids. Keep this
  // equality comparison inside its envelope, while the original M4 run retains the full day.
  if(customerRead) await e.write('save_practitioner_schedule',{practitioner:staff,expected:1,
    week:Array.from({length:7},()=>[{opens:1020,closes:1200}])});
  await check('latest equality',at(12,0)-minute,true);
  // A grant created before the Staff's first recurring schedule keeps its original New York zone.
  fixtureClock('2026-03-01T00:00Z');
  await e.services[0].save({duration_minutes:30,min_notice_minutes:null,max_advance_days:null});
  sql(`update reserve_internal.staff_members set status='INACTIVE' where id='${staff}'`);
  staff=await createPractitioner(token,target,'Historical grant practitioner');
  sql(`update reserve_internal.staff_members set public_visible=true where id='${staff}'`);
  for(const [kind,service_id,location_id] of [['STAFF_SERVICE',service,null],['STAFF_LOCATION',null,location]]) {
    await catalogueRecord(token,target,'eligibility','link',{kind,staff_id:staff,service_id,location_id,enabled:true,
      online_bookable_override:null,duration_override_minutes:null,buffer_before_override_minutes:null,
      buffer_after_override_minutes:null,price_override_minor_units:null}).save();
  }
  await e.write('save_extra_availability',{entry:randomUUID(),practitioner:staff,on_date:'2026-11-18',opens:847,closes:967,expected:0,cancel:false});
  await e.setZone('UTC');zone='UTC';grid=15;
  await e.write('save_practitioner_schedule',{practitioner:staff,expected:0,week:Array.from({length:7},()=>[])});
  sql(`insert into reserve_internal.operator_booking_policies values('${target}','${staff}',15,false)`);
  await check('cross-zone grant origin',at(18,19)+22*minute,true,{mode:'NO_PREFERENCE'});
  await check('cross-zone grant off-grid',at(18,19)+23*minute,false);
  if(customerRead)console.log('Customer projection comparisons with M3, SQL and M4 outcomes:',checks);
  audit(target);console.log('Matched preview, SQL predicate, authoritative creation and move:',checks);
}));
} finally {
  if(publishedTenant)sql("delete from reserve_sample.publication where tenant_id='"+publishedTenant+"' and slug='parity-studio'");
  if(previousAdapter)sql(previousAdapter);
  await customerRead?.close();
}
