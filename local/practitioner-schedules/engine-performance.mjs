import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import console from 'node:console';
import { cpus, release, platform } from 'node:os';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { at, audit, committed, fixedCommitClock, withEngine } from './engine-fixture.mjs';
import { rpc, sql } from './fixture.mjs';

const compact=process.argv.includes('--compact');
const rounds=compact?2:4;
const pct=(values,p)=>Math.round([...values].sort((a,b)=>a-b)[Math.ceil(values.length*p)-1]);
console.log('environment',platform(),release(),cpus()[0].model,cpus().length,process.version,sql('show server_version'));
let nextDay=0;
async function measure(label,size,width,make) {
  const samples=[],reasons={};
  let coldBatchMs;
  let attempts=0,aborts=0,timeouts=0,success=0,elapsed=0;
  for(let round=-1;round<rounds;round++) {
    // Every batch has fresh synthetic times, including the discarded warm-up.
    const requests=await make(at(1+nextDay++,1),width);
    const begin=performance.now();
    const results=await Promise.all(requests.map(async({engine,q,cmd})=>{
      let calls=0,serialized=0,timeout=0;
      const transport=async(name,args)=>{
        calls++;
        const res=await rpc(engine.token,name,args);
        if(!res.ok) {
          const error=await res.clone().json();
          if(['40001','40P01'].includes(error.code)) serialized++;
          if(error.code==='57014') timeout++;
        }
        return res;
      };
      const start=performance.now();
      const result=cmd?await engine.change(cmd,transport):await engine.create(q,args=>transport('create_operator_appointment',args));
      return {result,ms:performance.now()-start,calls,serialized,timeout};
    }));
    const duration=performance.now()-begin;
    if(round<0) { coldBatchMs=Math.round(duration); continue; }
    elapsed+=duration;
    for(const {result,ms,calls,serialized,timeout} of results) {
      samples.push(ms);attempts+=calls;aborts+=serialized;timeouts+=timeout;
      if(result.ok) success++;else reasons[result.reason]=(reasons[result.reason]??0)+1;
    }
  }
  console.log('measurement',JSON.stringify({label,size,width,samples:samples.length,cold_batch_ms:coldBatchMs,max_ms:Math.round(Math.max(...samples)),median_ms:pct(samples,.5),p95_ms:pct(samples,.95),
    committed:success,failures:reasons,attempts,serialization_or_deadlock_aborts:aborts,explicit_timeouts:timeouts,
    commitments_per_second:+(success/(elapsed/1000)).toFixed(2)}));
}

function profile(e) {
  const claims=JSON.parse(Buffer.from(e.token.split('.')[1],'base64url').toString());
  const q=e.proposal(at(200)), literal=str=>"'"+str.replaceAll("'","''")+"'";
  const statements={
    named:`select public.reserve_read_service_day('${e.target}','${e.service}','${e.people[0]}','${e.location}','2026-11-02','NAMED')`,
    aggregate:`select public.reserve_read_no_preference_day('${e.target}','${e.service}','${e.location}','2026-11-02')`,
    protected_create:`select public.reserve_create_operator_appointment('${e.target}','${e.service}','${e.location}',${q.start_ms},'NAMED','${q.practitioner}','${q.customer}','${q.request_key}')`
  };
  for(const [label,statement] of Object.entries(statements)) {
    const result=JSON.parse(sql(`begin isolation level serializable;set local role authenticated;set local request.jwt.claims=${literal(JSON.stringify(claims))};
      explain(analyze,buffers,format json) ${statement};rollback`))[0];
    console.log('plan',label,JSON.stringify({execution_ms:result['Execution Time'],planning_ms:result['Planning Time'],
      hits:result.Plan['Shared Hit Blocks'],reads:result.Plan['Shared Read Blocks']}));
  }
  const result=JSON.parse(sql(`explain(analyze,buffers,format json) select id from reserve_internal.appointments
    where tenant_id='${e.target}' and staff_id='${q.practitioner}' and reserve_internal.consumes_capacity(status)
    and occupied && int8range(${q.start_ms}::bigint,${q.start_ms+1800000}::bigint,'[)')`))[0];
  console.log('plan occupancy',JSON.stringify({ms:result['Execution Time'],plan:result.Plan['Node Type'],
    index:result.Plan['Index Name']??result.Plan.Plans?.[0]?.['Index Name']}));
}

await fixedCommitClock(()=>withEngine(async e=>{
  const independent=(instant,width)=>Array.from({length:width},(_,i)=>({engine:e,q:e.proposal(instant+i*3600000,e.people[i%e.people.length])}));
  for (const size of compact?[1,2]:[1,2,5,10,20]) {
    while(e.people.length<size) await e.add();
    for(const mode of ['named','no_preference']) {
      await measure(mode,size,1,t=>[{engine:e,q:e.proposal(t,mode==='named'?e.people[0]:null)}]);
    }
    if(size===2 || size===5 || size===10) {
      await measure('independent',size,size,independent);
      await measure('scarce',size,size,(t,n)=>Array.from({length:n},()=>({engine:e,q:e.proposal(t)})));
    }
    audit(e.target);
    if(size===(compact?2:20)) profile(e);
  }
  try {
    await measure('mixed',e.people.length,3,async t=>{
    const id1=committed(await e.create(e.proposal(t))).appointment_id;
    const id2=committed(await e.create(e.proposal(t+3600000))).appointment_id;
    return [{engine:e,cmd:e.cancel(id1,1)},{engine:e,cmd:e.move(id2,1,t+2*3600000)},{engine:e,q:e.proposal(t+5*3600000)}];
    });
  } catch (error) {
    // A refused setup commitment leaves no valid appointment to cancel or move.
    // Keep the failed result and run the independent-tenant control.
    if (!['transaction_unavailable','retry_exhausted'].some(reason=>
      error.message===JSON.stringify({ok:false,reason}))) throw error;
    process.exitCode=1;
    console.log('Mixed workload setup failed',error.message);
  }
  await withEngine(async other=>{
    await other.add();
    await measure('two_tenants_named',e.people.length,2,t=>[e,other].map(engine=>({engine,q:engine.proposal(t)})));
    assert.ok(audit(other.target).appointments.length>0);
  },e.client);
  assert.ok(audit(e.target).appointments.length>0);
}));
