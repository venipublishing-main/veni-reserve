import {withFixtureClock} from "./fixture.mjs";
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import console from 'node:console';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { authorize, newUser, rpc, sql, uuid } from './fixture.mjs';
import { at, audit, committed, fixedCommitClock, minute, records, withEngine } from './engine-fixture.mjs';

async function withFence(statement, work) {
  const child=spawn('docker',['exec','-i','supabase_db_reserve_m32_local','psql','-XAtq','-v','ON_ERROR_STOP=1','-U','postgres']);
  const closed=once(child,'close');
  try {
    const lines=createInterface({input:child.stdout});
    const ready=new Promise(resolve=>lines.on('line',line=>{if(line==='ready') resolve(true);}));
    child.stdin.write("set application_name='m44_fixture';begin isolation level serializable;"+statement+";\n\\echo ready\n");
    try {assert.equal(await Promise.race([ready,closed.then(()=>false)]),true,'Fixture closed before acquiring its fence');}
    finally {lines.close();}
    await work(async()=> {
      const begin=performance.now();
      for(let n=0;n<50;n++) {
        const waitMs=sql("select round(extract(epoch from clock_timestamp()-l.waitstart)*1000) from pg_locks l where not l.granted and l.waitstart is not null and exists(select from pg_stat_activity h where h.pid=any(pg_blocking_pids(l.pid)) and h.application_name='m44_fixture') limit 1");
        if(waitMs!=='') { console.log('Observed PostgreSQL lock age in ms',Number(waitMs)); return begin; }
        await delay(30);
      }
      assert.fail('No database lock waiter observed');
    },()=>child.stdin.end('commit;\n'));
  } finally {
    if(!child.stdin.writableEnded) child.stdin.end('rollback;\n');
    assert.equal((await closed)[0],0);
  }
}

// Established lifecycle fixtures can include privileged v1 records. Preserve their actual contents;
// operational cardinality assertions below apply only to the newly registered acceptance tenants.
const previousTenants=JSON.parse(sql("select coalesce(jsonb_agg(distinct tenant_id),'[]') from reserve_internal.appointment_mutation_receipts"));
const beforeExisting=previousTenants.map(records);

await fixedCommitClock(()=>withEngine(async e=>{
  const {target,token,client,add,create,proposal,change,move,cancel,status,confirm}=e;
  const a=await add(), b=await add();
  const book=async (start,staff=a)=>committed(await create(proposal(start,staff))).appointment_id;
  const check=async (id,rev,expectedStatus,occupied)=>{
    const current=await e.read(id);
    assert.equal(current.revision,rev);assert.equal(current.status,expectedStatus);
    const result=await e.occupancy(current.staff_id,current.start_ms,current.start_ms+minute);
    assert.equal(result.count,Number(occupied));audit(target);
    return current;
  };
  const denied=(out,reason)=>assert.deepEqual(out,{ok:false,reason});
  const lost=async response=>{
    const res=await response; assert.ok(res.ok); await res.text();
    throw Error('Committed HTTP response lost before delivery');
  };

  await test('deployed local catalogue grants and protection on all operational relations',()=>{
    const grants=sql(`select bool_and(c.relrowsecurity and
        not has_any_column_privilege(r,c.oid,'INSERT, UPDATE') and not has_table_privilege(r,c.oid,'DELETE, TRUNCATE'))
      from pg_class c cross join unnest(array['anon','authenticated','service_role']) r
      where c.relnamespace='reserve_internal'::regnamespace and c.relname in ('appointments','customers','booking_participants',
        'appointment_history','operator_booking_requests','appointment_mutation_receipts','appointment_outbox')`);
    assert.equal(grants,'t');
    assert.equal(sql(`select count(*) from pg_proc where pronamespace='public'::regnamespace and proname in
      ('reserve_create_operator_appointment','reserve_reschedule_operator_appointment','reserve_cancel_operator_appointment',
       'reserve_transition_operator_appointment','reserve_confirm_operator_appointment') and not prosecdef
      and 'default_transaction_isolation=serializable'=any(proconfig) and 'search_path=""'=any(proconfig)
      and has_function_privilege('authenticated',oid,'EXECUTE') and not has_function_privilege('anon',oid,'EXECUTE')`),'5');
    assert.equal(sql(`select count(*) from pg_roles where rolname in ('reserve_booking_executor','reserve_lifecycle_executor',
      'reserve_booking_fence_executor','reserve_schedule_executor') and not rolcanlogin and not rolsuper and not rolbypassrls`),'4');
  });

  await test('complete journeys reconcile lost create and move responses, including after cancellation',async()=>{
    const q=proposal(at(1));denied(await create(q,args=>lost(rpc(token,'create_operator_appointment',args))),'outcome_unknown');
    const receipt=committed(await create(q)), id=receipt.appointment_id;
    const original=await check(id,1,'SCHEDULED',true), blocker=await book(at(1,10));
    const before=records(target);
    denied(await change(move(id,1,at(1,10))),'capacity_conflict');
    assert.deepEqual(records(target),before);await check(id,1,'SCHEDULED',true);
    const m=move(id,1,at(1)+15*minute);
    denied(await change(m,(name,args)=>lost(rpc(token,name,args))),'outcome_unknown');
    const moved=committed(await change(m));await check(id,2,'SCHEDULED',true);
    assert.deepEqual(committed(await create(q)),receipt);
    const c=cancel(id,2);committed(await change(c));await check(id,3,'CANCELLED',false);
    assert.deepEqual(committed(await change(m)),moved);
    assert.equal((await e.read(id)).booking_ref,original.booking_ref);
    await book(at(1));await check(blocker,1,'SCHEDULED',true);
    for(const end of ['COMPLETED','NO_SHOW']) {
      const id=await book(at(2));
      let rev=1;
      if(end==='COMPLETED') {
        committed(await change(confirm(id,rev++,'DECLINED')));await check(id,rev,'SCHEDULED',true);
        for(const state of ['CHECKED_IN','IN_PROGRESS']) {committed(await change(status(id,rev++,state)));await check(id,rev,state,true);}
      }
      const finish=async()=>committed(await change(status(id,rev++,end)));
      if(end==='NO_SHOW') await withFixtureClock(at(2)+15*minute,finish); else await finish();
      await check(id,rev,end,false);
    }
  });

  await test('scarce, identical, alternative and independent capacity races preserve all six relations',async()=>{
    for(const [day,count,identical] of [[3,2,false],[4,4,false],[5,3,true]]) {
      const q=proposal(at(day)), before=audit(target);
      const results=await Promise.all(Array.from({length:count},()=>create(identical?q:proposal(at(day)))));
      const winners=results.filter(r=>r.ok);
      assert.equal(winners.length,identical?count:1,JSON.stringify(results));
      assert.equal(new Set(winners.map(r=>r.receipt.appointment_id)).size,1);
      for(const failure of results.filter(r=>!r.ok)) assert.ok(['capacity_conflict','retry_exhausted'].includes(failure.reason));
      assert.equal(audit(target).appointments.length,before.appointments.length+1);
    }
    const id=await book(at(6));
    for(const cmd of [move(id,1,at(6,10)),cancel(id,2)]) {
      const out=await Promise.all([change(cmd),change(cmd),change(cmd)]);
      assert.deepEqual(out.map(committed),Array(3).fill(out[0].receipt));
      await check(id,cmd.args.expected+1,cmd.operation==='cancelled'?'CANCELLED':'SCHEDULED',cmd.operation!=='cancelled');
    }
    await Promise.all([book(at(7),a),book(at(7),b)]);audit(target);
    await book(at(8),a);
    const last=await Promise.all([create(proposal(at(8),null)),create(proposal(at(8),null))]);
    assert.equal(last.filter(r=>r.ok).length,1);assert.equal(last.find(r=>r.ok).receipt.staff_id,b);
    denied(last.find(r=>!r.ok),'capacity_conflict');audit(target);
  });

  await test('mixed revision and capacity races accept only serial outcomes',async()=>{
    for(const [day,kind] of [[9,'move'],[10,'cancel'],[11,'create'],[12,'status'],[13,'confirmation']]) {
      const id=await book(at(day)), dest=at(day,10), competing={
        move:()=>change(move(id,1,at(day,11))),cancel:()=>change(cancel(id,1)),create:()=>create(proposal(dest)),
        status:()=>change(status(id,1,'CHECKED_IN')),confirmation:()=>change(confirm(id,1,'PENDING'))
      };
      const [one,two]=await Promise.all([change(move(id,1,dest)),competing[kind]()]);
      assert.equal(Number(one.ok)+Number(two.ok),1,JSON.stringify([one,two]));
      denied(one.ok?two:one,kind==='create'?'capacity_conflict':'revision_conflict');
      const current=await e.read(id);
      assert.equal(current.revision,kind==='create' && two.ok?1:2);
      assert.equal(current.start_ms,one.ok?dest:kind==='move'?at(day,11):at(day));
      if(kind==='create') assert.equal((await e.occupancy(a,dest,dest+minute)).count,1);
      audit(target);
    }
    const id=await book(at(14)), [c,replacement]=await Promise.all([change(cancel(id,1)),create(proposal(at(14)))]);
    committed(c);
    if(!replacement.ok) denied(replacement,'capacity_conflict');
    assert.equal((await e.read(id)).status,'CANCELLED');
    assert.equal((await e.occupancy(a,at(14),at(14)+minute)).count,Number(replacement.ok));audit(target);
  });

  await test('initial history, both receipts, outbox and retry exhaustion roll back the complete tenant state',async()=>{
    const id=await book(at(15));
    for(const [table,phase,code] of [['appointment_history','create','P0001'],['operator_booking_requests','create','P0001'],
      ['appointment_mutation_receipts','move','P0001'],['appointment_history','cancel','P0001'],['appointment_outbox','move','P0001'],
      ['appointment_outbox','create','40001']]) {
      const before=records(target);let attempts=0;
      sql(`create function reserve_internal.m44_abort() returns trigger language plpgsql as $$begin raise exception using errcode='${code}',message='fixture';end$$;
        create trigger m44_abort before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.m44_abort()`);
      try {
        const result=phase==='create'?await create(proposal(at(16)),args=>{attempts++;return rpc(token,'create_operator_appointment',args);}):
          await change(phase==='move'?move(id,1,at(16)):cancel(id,1));
        denied(result,code==='40001'?'retry_exhausted':'transaction_unavailable');
        if(code==='40001') assert.equal(attempts,3);
        assert.deepEqual(records(target),before);await check(id,1,'SCHEDULED',true);
      } finally {sql(`drop trigger m44_abort on reserve_internal.${table};drop function reserve_internal.m44_abort()`);}
    }
  });

  await test('configuration commits while create and move are waiting on the tenant fence',async()=>{
    const id=await book(at(17));
    for(const mutation of [false,true]) {
      const before=records(target);
      await withFence(`update reserve_internal.operator_booking_services set resources_required=true where tenant_id='${target}'`,
        async(wait,release)=>{
          const command=mutation?change(move(id,1,at(18))):create(proposal(at(18)));
          const begin=await wait();release();
          denied(await command,'required_source_unavailable');
          console.log('Observed config lock and retry, submission to rejection ms',mutation?'move':'create',Math.round(performance.now()-begin));
        });
      assert.deepEqual(records(target),before);await check(id,1,'SCHEDULED',true);
      sql(`update reserve_internal.operator_booking_services set resources_required=false where tenant_id='${target}'`);
    }
  });

  await test('custom capability separation, actor keys and serialisation with membership revocation',async()=>{
    const user=await newUser(), cred=await authorize(client,user.token), member=randomUUID(), role=randomUUID();
    sql(`begin isolation level serializable;insert into reserve.users(id) values('${uuid(user.id)}');
      insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
      insert into reserve.roles(id,kind,tenant_id,code,display_name) values('${role}','CUSTOM','${target}','audit_m44','Synthetic operator');
      insert into reserve.membership_roles(membership_id,role_id) values('${member}','${role}');commit`);
    function caps(...codes) {
      sql(`begin isolation level serializable;delete from reserve.role_permissions where role_id='${role}';
        ${codes.map(c=>`insert into reserve.role_permissions values('${role}','${c}');`).join('')} commit`);
    }
    const id=await book(at(19)), q=proposal(at(20)), createAs=args=>rpc(cred,'create_operator_appointment',args);
    const as=(cmd)=>change(cmd,(n,args)=>rpc(cred,n,args));
    // v36 also requires workspace tenant access on this historical M4 read.
    if (sql("select to_regprocedure('public.reserve_appointment_detail(uuid,uuid,integer,integer)') is not null")==='t') {
      caps('appointments.read_all');
      assert.equal((await rpc(cred,'operator_appointment',{target,booking:id})).status,403);
    }
    caps('tenant.read','appointments.read_all');
    assert.ok((await rpc(cred,'operator_appointment',{target,booking:id})).ok);
    denied(await as(cancel(id,1)),'unauthorized');denied(await as(move(id,1,at(22))),'unauthorized');
    denied(await create(q,createAs),'unauthorized');
    caps('appointments.create','availability.read_all');
    const first=committed(await create(q,createAs));assert.equal((await rpc(cred,'operator_appointment',{target,booking:id})).status,403);
    const second=committed(await create({...q,start_ms:at(20,10)}));assert.notEqual(first.appointment_id,second.appointment_id);
    caps('appointments.read_all','appointments.update_all','availability.read_all');
    const reviewedMove=move(id,1,at(21));
    if (sql("select to_regprocedure('public.reserve_appointment_move_day(uuid,uuid,integer,date)') is not null")==='t') {
      denied(await as(reviewedMove),'unauthorized');
      caps('tenant.read','appointments.read_all','appointments.update_all','availability.read_all');
    }
    committed(await as(reviewedMove));denied(await as(cancel(id,2)),'unauthorized');
    caps('appointments.read_all','appointments.cancel_all');denied(await as(confirm(id,2,'DECLINED')),'unauthorized');
    caps('tenant.read','appointments.read_all','appointments.cancel_all');
    const cmd=cancel(id,2);
    await withFence(`select generation from reserve_internal.operator_booking_gates where tenant_id='${target}' for update`,
      async(wait,release)=>{
        const attempt=as(cmd);await wait();
        sql(`begin isolation level serializable;update reserve.memberships set status='REVOKED' where id='${member}';commit`);
        release();
        const out=await attempt;
        if(!out.ok) denied(out,'unauthorized');
        assert.equal((await e.read(id)).revision,out.ok?3:2);
      });
    denied(await as(cmd),'unauthorized');denied(await create(q,createAs),'unauthorized');audit(target);
  });

  await test('independent tenant commits while first tenant holds its configuration lock',async()=>{
    await withEngine(async other=>{
      await other.add();
      const q=proposal(at(25)), foreign={...other.proposal(at(25)),request_key:q.request_key};
      await withFence(`select generation from reserve_internal.operator_booking_gates where tenant_id='${target}' for update`,
        async(wait,release)=>{
          const blocked=create(q);await wait();
          committed(await other.create(foreign));audit(other.target);release();committed(await blocked);
        });
      audit(target);
    },client);
  });
}));
assert.deepEqual(previousTenants.map(records),beforeExisting);
console.log('Existing M4.3 mutation receipts preserved:',beforeExisting.reduce((n,d)=>n+d.appointment_mutation_receipts.length,0));
