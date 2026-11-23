import console from 'node:console';
import assert from 'node:assert/strict';
import { cpus, platform, release } from 'node:os';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { revalidateAvailability } from '../../app/lib/revalidate-availability.server.ts';
import { fixtureSource, fixturePlan } from '../../tests/fixtures/location-constraints.ts';
import { fixtureOccupancy } from '../../tests/fixtures/occupancy.ts';
import { rpc, sql } from './fixture.mjs';
import { withBusiness } from './acceptance-fixture.mjs';

const samples = 7;
const minute = 60_000;
const rooms = ['00000000-0000-4000-8000-000000000011','00000000-0000-4000-8000-000000000012'];
const quantile = (rows,p) => [...rows].sort((a,b)=>a-b)[Math.ceil(rows.length*p)-1];
console.log(JSON.stringify({node:process.version,os:platform()+' '+release(),cpu:cpus()[0].model,logical:cpus().length,
  postgres:sql('show server_version'),samples,warmups:1}));
await withBusiness(async ({target,token,people,locations,services,setZone,addPerson}) => {
  for (const size of [1,5,20,50,100]) {
    if (size === 5) await setZone('Africa/Johannesburg');
    while (people.length < size) await addPerson();
    if (size < Number(process.argv[3] ?? 1)) continue;
    for (const profile of [0,1]) {
      const on_date = profile ? '2026-11-01' : '2026-11-23';
      const start = Date.parse(on_date+'T08:30Z');
      const key = {target,service:services[profile].id,location:locations[profile].id,on_date,start};
      const intervals = profile ? people.flatMap(staffId=>Array.from({length:48},(_,i)=>({
        staffId,start:start+(i-52)*5*minute,end:start+(i-52)*5*minute+minute}))) : [];
      const healthy = fixtureOccupancy(target,intervals);
      for (const mode of ['NAMED','NO_PREFERENCE']) {
        const rows = [];
        for (let n=0;n<=samples;n++) {
          let db=0, adapters=0, queries=0, sourceCalls=0, httpError=null;
          const timed = fn => async (...args) => {
            const before=performance.now();
            try { return await fn(...args); }
            finally { adapters+=performance.now()-before; sourceCalls++; }
          };
          const fetchDay = name => async q => {
            const before=performance.now();
            const response=await rpc(token,name,q);
            const body=await response.text();
            db+=performance.now()-before; queries++;
            if (!response.ok) httpError=JSON.parse(body).code;
            return new globalThis.Response(body,{status:response.status});
          };
          // All timed synthetic reads are synchronous computations inside resolved promises.
          // Measure the computation itself, avoiding double-counting overlapping await spans.
          const timedSource = source => ({...source,read:q=>{
            const before=performance.now();
            try {return source.read(q);} finally {adapters+=performance.now()-before;sourceCalls++;}
          }});
          const occupancy = timed(async subject=>{
            if (profile && size>1 && subject.staffId===people[0]) throw Error('Synthetic unavailable');
            const plan=await healthy(subject);
            return {...plan,appointment:timedSource(plan.appointment)};
          });
          const constraints = timed(async q=>({...fixturePlan(q),requirements:profile?rooms.map(fixed=>({fixed})):[],
            resources:profile?Object.fromEntries(rooms.map(id=>[id,timedSource(fixtureSource(q,'resource_capacity',id,[]))])):{}}));
          const before=performance.now();
          const decision=await revalidateAvailability({...key,selection:{mode,practitioner:people[0]}},{
            named:fetchDay('read_service_day'),aggregate:fetchDay('read_no_preference_day'),occupancy,constraints,grid:()=>({interval:15})});
          const total=performance.now()-before;
          if (httpError !== null) {
            assert.equal(httpError,'57014'); // Record the normal authenticated statement timeout as a failed sample.
            assert.equal(decision.reason,'availability_unavailable');
          } else if (profile && size>1 && mode==='NAMED') assert.equal(decision.reason,'occupancy_unavailable');
          else assert.equal(decision.ok,true,JSON.stringify(decision));
          assert.equal(queries,1);
          if (n) rows.push({timeout:httpError !== null,total,db,adapters,engine:total-db-adapters,queries,sourceCalls,rss:process.memoryUsage().rss/1048576});
        }
        const summary = Object.fromEntries(['total','db','adapters','engine'].map(key=>[key,
          [0.5,0.95].map(p=>Number(quantile(rows.map(r=>r[key]),p).toFixed(2)))]));
        console.log(JSON.stringify({size,profile,mode,...summary,rpc:1,timeouts:rows.filter(r=>r.timeout).length,sourceCalls:rows[0].sourceCalls,
          rssMiB:Math.ceil(Math.max(...rows.map(r=>r.rss)))}));
      }
    }
  }
  // The discovery join in read_no_preference_day, inspected separately from the protected RPC.
  console.log(sql("explain (analyze,buffers) select p.id,p.sort_order from reserve_internal.eligibility_links e join reserve_internal.staff_members p on p.tenant_id=e.tenant_id and p.id=e.staff_id where e.tenant_id='"+target+"' and e.kind='STAFF_SERVICE' and e.service_id='"+services[0].id+"' and e.enabled"));
});
