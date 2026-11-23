import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { canonicalAppointmentOccupancy } from '../../app/lib/appointment-occupancy.server.ts';
import { unconnectedConstraints } from '../../app/lib/location-constraints.server.ts';
import { revalidateAvailability } from '../../app/lib/revalidate-availability.server.ts';
import { withBusiness } from './acceptance-fixture.mjs';
import { authorize, catalogueRecord, createBusiness, newUser, ok, registerClient, request, rpc, sql, uuid } from './fixture.mjs';

const table='reserve_internal.appointments', journal='reserve_internal.appointment_history';
const states=['SCHEDULED','CHECKED_IN','IN_PROGRESS','COMPLETED','CANCELLED','NO_SHOW'];
const minute=60000, date='2026-11-23', at=Date.parse(date+'T09:00Z');
const quote=value=>"'"+String(value).replaceAll("'","''")+"'";
const denied=async response=>{assert.equal(response.status,403);assert.equal((await response.json()).code,'42501');};
function fails(statement,reason) {
  assert.throws(()=>sql(statement),error=>reason.test(String(error.stderr)));
}
await test('SQL lifecycle unit matrix covers all 36 directed pairs and six capacity classes',()=>{
  const transitions=JSON.parse(sql(`select json_agg(a::text||'>'||b::text order by a,b)
    from unnest(enum_range(null::reserve_internal.appointment_status)) a
    cross join unnest(enum_range(null::reserve_internal.appointment_status)) b
    where reserve_internal.appointment_transition(a,b)`));
  assert.deepEqual(transitions.sort(),['SCHEDULED>CHECKED_IN','SCHEDULED>COMPLETED','SCHEDULED>CANCELLED',
    'SCHEDULED>NO_SHOW','CHECKED_IN>IN_PROGRESS','IN_PROGRESS>COMPLETED'].sort());
  assert.deepEqual(JSON.parse(sql('select json_agg(reserve_internal.consumes_capacity(s) order by s) from unnest(enum_range(null::reserve_internal.appointment_status)) s')),
    [true,true,true,false,false,false]);
});
await withBusiness(async ({target,owner,token,client,services,locations,addPerson})=>{
  const a=await addPerson(), b=await addPerson();
  const service=services[0].id, location=locations[0].id;
  const outsider=await newUser(), foreignToken=await authorize(client,outsider.token);
  const foreign=await createBusiness(foreignToken,'UTC');
  const base={target,service,location,on_date:date,start:at};
  const readArgs={target,practitioner:a,from_ms:at,until_ms:at+30*minute};
  const raw=(q=readArgs,credential=token)=>rpc(credential,'read_appointment_occupancy',q);
  function decision(selection,patch={},credential=token) {
    return revalidateAvailability({...base,selection,...patch},{
      named:q=>rpc(credential,'read_service_day',q),aggregate:q=>rpc(credential,'read_no_preference_day',q),
      grid:()=>({interval:15}),constraints:unconnectedConstraints,occupancy:canonicalAppointmentOccupancy(q=>raw(q,credential),60000),
    });
  }
  const named={mode:'NAMED',practitioner:a}, any={mode:'NO_PREFERENCE'};
  function insert(id,start,patch={}) {
    const attributes={id,tenant_id:target,booking_ref:'VR-'+id.slice(0,12).toUpperCase(),staff_id:a,service_id:service,
      location_id:location,status:'SCHEDULED',confirmation:'PENDING',booking_source:'ADMIN',action_source:'ADMIN',
      actor_user_id:owner.id,revision:1,service_name:'Synthetic session',staff_name:'Synthetic practitioner',
      location_name:'Synthetic site',practitioner_timezone:'UTC',location_timezone:'UTC',price_minor_units:2500,currency:'ZAR',
      duration_minutes:30,buffer_before_minutes:0,buffer_after_minutes:0,notice_minutes:0,horizon_days:3650,grid_minutes:15,
      start_ms:start,...patch};
    return 'insert into '+table+' ('+Object.keys(attributes).join(',')+') values ('+Object.values(attributes).map(quote).join(',')+')';
  }
  const update=(id,fields)=>'update '+table+' set revision=revision+1, '+fields+' where id='+quote(id);
  const status=(id,state)=>sql(update(id,'status='+quote(state)));
  const id=randomUUID();
  await test('live OAuth occupancy blocks named, selects alternate Staff and preserves historical buffers/price',async()=>{
    await services[0].save({price_minor_units:2500,currency_override:'ZAR',buffer_after_minutes:5});
    sql(insert(id,at-30*minute,{buffer_after_minutes:5}));
    await services[0].save({duration_minutes:15,buffer_after_minutes:0,price_minor_units:5000});
    const span={start:at-30*minute,end:at+5*minute};
    const response=await ok(await raw());
    assert.deepEqual(response,{tenant_id:target,staff_id:a,from_ms:at,until_ms:at+30*minute,
      observed_ms:Date.parse('2026-03-01T00:00Z'),count:1,intervals:[span]});
    assert.deepEqual(await decision(named),{ok:false,reason:'busy'});
    assert.equal((await decision(any)).staffId,b);
    assert.equal(sql('select duration_minutes||\',\'||price_minor_units from '+table+' where id='+quote(id)),'30,2500');
    await services[0].save({duration_minutes:30});
  });
  await test('confirmation is independent; arrival and in-progress consume capacity; completion releases it',async()=>{
    sql(update(id,"confirmation='DECLINED'"));
    for (const state of states.slice(0,3)) {
      if (state!=='SCHEDULED') status(id,state);
      assert.deepEqual(await decision(named),{ok:false,reason:'busy'});
      assert.equal((await ok(await raw())).count,1);
    }
    status(id,'COMPLETED');
    assert.equal((await ok(await raw())).count,0);
    assert.equal((await decision(named)).ok,true);
    fails(update(id,"status='SCHEDULED'"),/Invalid appointment revision/);
    fails(update(id,"confirmation='CONFIRMED'"),/Invalid appointment revision/);
    const rows=JSON.parse(sql('select json_agg(h order by revision) from '+journal+' h where appointment_id='+quote(id)));
    assert.deepEqual(rows.map(r=>r.revision),[1,2,3,4,5]);
    assert.deepEqual(rows.map(r=>r.actions),[['created'],['confirmation'],['status'],['status'],['status']]);
    assert.equal(rows[0].previous_snapshot,null);
    for (const [index,row] of rows.entries()) {
      assert.equal(row.actor_user_id,owner.id); assert.equal(row.action_source,'ADMIN');
      if (index) assert.deepEqual(row.previous_snapshot,rows[index-1].new_snapshot);
    }
    assert.equal(rows[4].new_snapshot.price_minor_units,2500);
    for (const action of ['delete from '+journal,'update '+journal+' set revision=revision','truncate '+journal,'delete from '+table])
      assert.throws(()=>sql(action));
  });
  await test('cancellation and no-show release capacity, adjacent and single-millisecond overlaps are exact',async()=>{
    for (const terminal of ['CANCELLED','NO_SHOW']) {
      const key=randomUUID(); sql(insert(key,at-30*minute+1));
      assert.deepEqual(await decision(named),{ok:false,reason:'busy'});
      status(key,terminal);
      assert.equal((await decision(named)).ok,true);
    }
    const edge=randomUUID(); sql(insert(edge,at-30*minute));
    assert.equal((await decision(named)).ok,true);
    sql(insert(randomUUID(),at)); // exactly adjacent same practitioner
    sql(insert(randomUUID(),at,{staff_id:b})); // same physical Location, independent practitioner
    fails(insert(randomUUID(),at-30*minute-1),/exclusion constraint/);
    const midnight=Date.parse(date+'T00:00Z');
    sql(insert(randomUUID(),midnight-15*minute));
    assert.deepEqual(await decision(named,{start:midnight}),{ok:false,reason:'busy'});
    assert.deepEqual((await ok(await raw({...readArgs,from_ms:midnight,until_ms:midnight+minute}))).intervals,
      [{start:midnight-15*minute,end:midnight+15*minute}]);
  });
  await test('tenant-consistent identities, stable reference, revision and snapshot integrity enforced',()=>{
    const key=randomUUID(),when=at+180*minute;
    for (const patch of [{staff_id:foreign.practitioner},{actor_user_id:outsider.id},{service_id:randomUUID()},
      {location_id:randomUUID()},{tenant_id:foreign.target}]) fails(insert(randomUUID(),when,patch),/foreign key/);
    for (const patch of [{revision:2},{status:'COMPLETED'},{currency:'zzz'},{buffer_after_minutes:-1},{location_timezone:'Unknown/Place'}])
      assert.throws(()=>sql(insert(randomUUID(),when,patch)));
    sql(insert(key,when,{booking_source:'IMPORT',action_source:'IMPORT'}));
    for (const field of ["booking_ref='TEST'",'id='+quote(randomUUID()),"booking_source='ADMIN'","status='IN_PROGRESS'"])
      fails(update(key,field),/Invalid appointment revision/);
    fails('update '+table+" set revision=5,confirmation='CONFIRMED' where id="+quote(key),/Invalid appointment revision/);
    sql(update(key,'start_ms=start_ms+60000,staff_id='+quote(b)+",action_source='ADMIN'"));
    assert.deepEqual(JSON.parse(sql('select to_json(actions) from '+journal+' where revision=2 and appointment_id='+quote(key))),
      ['rescheduled','reassigned']);
    assert.equal(sql('select count(*) from '+journal+' where appointment_id='+quote(key)),'2');
  });
  await test('two real connections competing for one Staff interval commit only one Appointment and history row',async()=>{
    const when=at+300*minute, ids=[randomUUID(),randomUUID()];
    const run=promisify(execFile);
    const results=await Promise.allSettled(ids.map(key=>run('docker',['exec','supabase_db_reserve_m32_local','psql',
      '-XAtq','-U','postgres','-v','ON_ERROR_STOP=1','-c','begin; '+insert(key,when)+'; select pg_sleep(0.3); commit;'])));
    assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
    assert.match(results.find(r=>r.status==='rejected').reason.stderr,/exclusion constraint/);
    assert.equal(sql('select count(*) from '+journal+' where appointment_id in ('+ids.map(quote).join(',')+')'),'1');
  });
  await test('foreign business has private capacity; scope, roles, live session and consent are enforced',async()=>{
    // Real canonical subjects in a second tenant. Its real appointment uses the same time.
    const otherService=catalogueRecord(foreignToken,foreign.target,'service','service',{name:'Foreign session',description:null,
      category:null,duration_minutes:30,price_minor_units:null,currency_override:null,price_display:'HIDDEN',buffer_before_minutes:0,
      buffer_after_minutes:0,min_notice_minutes:null,max_advance_days:null,public_visible:true,online_bookable:true,sort_order:0,status:'ACTIVE'});
    const otherSite=catalogueRecord(foreignToken,foreign.target,'location','location',{name:'Foreign site',kind:'PHYSICAL',
      description:null,timezone_override:'UTC',public_visible:true,sort_order:0,status:'ACTIVE'});
    await otherService.save(); await otherSite.save();
    const when=at+60*minute;
    sql(insert(randomUUID(),when,{tenant_id:foreign.target,staff_id:foreign.practitioner,actor_user_id:outsider.id,
      service_id:otherService.id,location_id:otherSite.id}));
    for (const patch of [{service_id:otherService.id},{location_id:otherSite.id}])
      fails(insert(randomUUID(),when,patch),/foreign key/);
    const otherQuery={target:foreign.target,practitioner:foreign.practitioner,from_ms:when,until_ms:when+minute};
    await denied(await raw(otherQuery)); await denied(await raw(readArgs,foreignToken));
    assert.equal((await ok(await raw(otherQuery,foreignToken))).count,1);
    assert.equal((await decision(named,{start:when})).ok,true);
    await denied(await raw({...readArgs,practitioner:foreign.practitioner}));
    for (const credential of [owner.token,await authorize(await registerClient(),owner.token)]) await denied(await raw(readArgs,credential));
    for (const role of [2,3,4]) {
      const user=await newUser(), membership=randomUUID();
      sql(`begin isolation level serializable; insert into reserve.users(id) values ('${uuid(user.id)}');
        insert into reserve.memberships(id,tenant_id,user_id,status) values ('${membership}','${target}','${user.id}','ACTIVE');
        insert into reserve.membership_roles(membership_id,role_id) values ('${membership}','10000000-0000-4000-8000-00000000000${role}'); commit;`);
      const credential=await authorize(client,user.token);
      if (role===4) await denied(await raw(readArgs,credential));
      else await ok(await raw(readArgs,credential));
    }
    // Exercise the executor's RLS independently of the RPC's explicit tenant predicate.
    for (const [credential,expected] of [[token,target],[foreignToken,foreign.target]]) {
      const claims=JSON.parse(Buffer.from(credential.split('.')[1],'base64url').toString());
      const session={role:'authenticated',sub:uuid(claims.sub),session_id:uuid(claims.session_id),
        client_id:uuid(claims.client_id),is_anonymous:false};
      const statement="begin; set local role reserve_schedule_executor; set local request.jwt.claims="+
        quote(JSON.stringify(session))+"; select distinct tenant_id from "+table+"; rollback;";
      const visible=execFileSync('docker',['exec','-i','supabase_db_reserve_m32_local','psql','-XAtq','-v',
        'ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],{input:statement,encoding:'utf8'});
      assert.equal(visible.trim(),expected);
    }
    const endpoint='/rest/v1/rpc/reserve_read_appointment_occupancy';
    const anonymous=await request(endpoint,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(readArgs)});
    assert.equal(anonymous.status,401);
    for (const method of ['GET','POST']) {
      const privateTable=await request('/rest/v1/appointments',{method,headers:{Authorization:'Bearer '+token,
        [method==='GET'?'Accept-Profile':'Content-Profile']:'reserve_internal','Content-Type':'application/json'},
        ...(method==='POST'?{body:'{}'}:{})});
      assert.equal(privateTable.ok,false);
    }
    const grants=sql("select bool_or(has_table_privilege(who,rel,priv)) from unnest(array['anon','authenticated','service_role']) who "+
      "cross join unnest(array['reserve_internal.appointments','reserve_internal.appointment_history']) rel "+
      "cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE']) priv");
    assert.equal(grants,'f');
    const columns=sql("select bool_or(has_any_column_privilege(who,rel,priv)) from unnest(array['anon','authenticated','service_role']) who "+
      "cross join unnest(array['reserve_internal.appointments','reserve_internal.appointment_history']) rel "+
      "cross join unnest(array['SELECT','INSERT','UPDATE']) priv");
    assert.equal(columns,'f');
    const fresh=await authorize(client,owner.token);
    assert.ok((await request('/auth/v1/logout?scope=local',{method:'POST',headers:{Authorization:'Bearer '+fresh}})).ok);
    await denied(await raw(readArgs,fresh));
    // The authorised projection succeeds, but its configured source uses a revoked bearer.
    const result=await revalidateAvailability({...base,selection:named,start:when},{
      named:q=>rpc(token,'read_service_day',q),aggregate:q=>rpc(token,'read_no_preference_day',q),grid:()=>({interval:15}),
      constraints:unconnectedConstraints,occupancy:canonicalAppointmentOccupancy(q=>raw(q,fresh),60000)});
    assert.deepEqual(result,{ok:false,reason:'occupancy_unavailable'});
    assert.equal((await request('/auth/v1/user/oauth/grants?client_id='+client.client_id,
      {method:'DELETE',headers:{Authorization:'Bearer '+owner.token}})).status,204);
    await denied(await raw());
  });
});
