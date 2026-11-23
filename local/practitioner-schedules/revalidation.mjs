import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { revalidateAvailability } from '../../app/lib/revalidate-availability.server.ts';
import { fixtureOccupancy } from '../../tests/fixtures/occupancy.ts';
import { fixturePlan, fixtureSource } from '../../tests/fixtures/location-constraints.ts';
import { rpc, request, fixtureClock } from './fixture.mjs';
import { withBusiness } from './acceptance-fixture.mjs';

await withBusiness(async ({target,token,locations,services,write,setZone,addPerson})=>{
  const a=await addPerson();
  await setZone('Africa/Johannesburg');
  const b=await addPerson();
  const on_date='2026-11-23', start=Date.parse(on_date+'T09:00Z'), minute=60000;
  const key={target,service:services[0].id,location:locations[0].id,on_date,start};
  const named={mode:'NAMED',practitioner:a}, any={mode:'NO_PREFERENCE'};
  const authority={named:q=>rpc(token,'read_service_day',q),aggregate:q=>rpc(token,'read_no_preference_day',q),
    grid:()=>({interval:15}),occupancy:fixtureOccupancy(target,[]),constraints:async q=>fixturePlan(q)};
  const read=(selection,patch={},changes={})=>revalidateAvailability({...key,selection,...patch},{...authority,...changes});
  const expected={ok:true,staffId:a,start,occupiedStart:start,serviceEnd:start+30*minute,occupiedEnd:start+30*minute};
  await test('fresh named and aggregate decisions return only the verified winner and buffered bounds',async()=>{
    for (const selection of [named,any]) {
      assert.deepEqual(await read(selection,{occupied:['forged'],interval:1,staffIds:[],earliest:Infinity}),expected);
      assert.deepEqual(await read(selection),expected);
      assert.deepEqual(await read(selection,{start:start+1}),{ok:false,reason:'invalid_local_time'});
      assert.deepEqual(await read(selection,{start:start+86400000}),{ok:false,reason:'invalid_local_time'});
    }
    assert.deepEqual(await read(named,{start:start+180*minute}),{ok:false,reason:'outside_staff_hours'});
    assert.deepEqual(await read(named,{start:start+minute}),{ok:false,reason:'off_grid'});
    const other={service:services[1].id,location:locations[1].id};
    assert.deepEqual(await read(named,other),{...expected,occupiedStart:start-5*minute,serviceEnd:start+45*minute,occupiedEnd:start+55*minute});
    assert.deepEqual(await read(named,{service:other.service}),{ok:false,reason:'service_location_unavailable'});
    for (const absolute of ['2026-11-23T00:00Z','2026-11-23T23:30Z']) {
      assert.deepEqual(await read(named,{...other,start:Date.parse(absolute)}),{ok:false,reason:'outside_staff_hours'});
    }
  });
  await test('same proposal sees committed edits, new database clock, closures and cancellation',async()=>{
    await services[0].save({duration_minutes:45,min_notice_minutes:30});
    fixtureClock('2026-11-23T08:30Z');
    for (const selection of [named,any]) assert.equal((await read(selection)).occupiedEnd,start+45*minute);
    fixtureClock('2026-11-23T08:30:01Z');
    for (const selection of [named,any]) assert.deepEqual(await read(selection),{ok:false,reason:'inside_notice_period'});
    fixtureClock('2026-03-01T00:00Z');
    const closure={entry:randomUUID(),practitioner:null,location:key.location,on_date,opens:null,closes:null};
    await write('save_dated_exception',{...closure,expected:0,cancel:false});
    for (const selection of [named,any]) assert.deepEqual(await read(selection),{ok:false,reason:'location_closed'});
    await write('save_dated_exception',{...closure,expected:1,cancel:true});
    await services[0].save({duration_minutes:30,min_notice_minutes:null});
    assert.deepEqual(await read(any),expected);
  });
  await test('permuting the roster, resource requirements and previous-day busy spans preserves the private decision',async()=>{
    const rooms=[randomUUID(),randomUUID()];
    const busy=[{staffId:a,start:start-12*60*minute,end:start+minute},{staffId:b,start:start-minute,end:start}];
    for (const reverse of [false,true]) {
      const order=list=>reverse?[...list].reverse():list;
      const aggregate=async q=>{
        const response=await authority.aggregate(q);
        assert.ok(response.ok);
        const payload=await response.json();
        return globalThis.Response.json({...payload,candidates:order(payload.candidates)});
      };
      const constraints=async q=>({...fixturePlan(q),requirements:order(rooms).map(fixed=>({fixed})),
        resources:Object.fromEntries(order(rooms).map(id=>[id,fixtureSource(q,'resource_capacity',id,[])]))});
      assert.deepEqual(await read(any,{},{aggregate,constraints,occupancy:fixtureOccupancy(target,order(busy))}),{...expected,staffId:b});
      assert.deepEqual(await read(any,{},{aggregate,constraints:async q=>({...fixturePlan(q),state:'INCOMPLETE'})}),
        {ok:false,reason:'constraints_unavailable'});
    }
  });
  await test('incomplete wiring, failed transport and revoked OAuth cannot expose operational details',async()=>{
    for (const selection of [named,any]) for (const dependency of ['constraints','occupancy','grid'])
      assert.deepEqual(await read(selection,{},{[dependency]:undefined}),{ok:false,reason:'availability_unavailable'});
    const faulty=async()=>{throw Error('private upstream metadata');};
    assert.deepEqual(await read(any,{},{aggregate:faulty}),{ok:false,reason:'availability_unavailable'});
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+token}})).ok);
    for (const selection of [named,any]) assert.deepEqual(await read(selection),{ok:false,reason:'availability_unavailable'});
  });
});
