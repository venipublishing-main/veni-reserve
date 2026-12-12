import assert from "node:assert/strict";
import {randomUUID,randomBytes,createHash} from "node:crypto";
import console from "node:console";
import {URL} from "node:url";
import {execFileSync} from "node:child_process";
import {approveClient,authorize,localProvider,newUser,ok,registerClient,request,rpc,signIn,sql,uuid} from "../../practitioner-schedules/fixture.mjs";
import {configurePractice} from "../practice-fixture.mjs";
import {review} from "./authority.mjs";

assert.equal(sql("select count(*) from supabase_migrations.schema_migrations"),"69");
const proof=v=>createHash("sha256").update(v).digest("hex");
const client=await registerClient();
approveClient(client);
const supplier=uuid(sql("insert into veni_billing.supplier(legal_name,jurisdiction) values('Synthetic M629 supplier','ZA') returning id"));
const book=uuid(sql("insert into veni_finance.book(supplier,currency,policy) values('"+supplier+"','ZAR','synthetic_accrual_v1') returning id"));
const gateway=randomBytes(32).toString("hex");
sql("insert into reserve_internal.desk_gateway(verifier) values(decode('"+proof(gateway)+"','hex'));insert into veni_orders.product values('reserve') on conflict do nothing;insert into veni_orders.capability values('reserve','workspace') on conflict do nothing");
// Only the platform bootstrap uses the local cluster custodian. Its credential
// is never passed to an applicant, reviewer, consumer or Worker.
function platform(statement) {
  const project=localProvider.origin.endsWith(":62921")?"reserve_m629_local":"reserve_m32_local";
  return execFileSync("docker",["exec","-i","supabase_db_"+project,"psql","-XAtq","-v","ON_ERROR_STOP=1","-U","supabase_admin","-d","postgres"],{input:statement,encoding:"utf8",stdio:["pipe","pipe","pipe"]}).trim();
}
const policy=uuid(platform("insert into veni_entitlement.policy(book,product,capability,version,basis,validity,proof,rule) values('"+book+"','reserve','workspace',1,'pilot',tstzrange(now(),now()+interval '1 hour'),'"+proof("disposable")+"','synthetic_full_invoice_hold_on_any_adjustment_v1') returning id"));
sql("insert into reserve_internal.workspace_release(policy,max_open) values('"+policy+"',2)");
const roles={verify:"veni_mandate_verifier",review:"veni_entitlement_reviewer",consume:"veni_entitlement_consumer"};
const connections={};
for (const [duty,group] of Object.entries(roles)){
  const person=await newUser(), password=randomBytes(32).toString("hex"), principal="m629_"+duty;
  sql("create role "+principal+" login password '"+password+"';grant "+group+" to "+principal+";insert into reserve_internal.workspace_reviewers values('"+principal+"','"+uuid(person.id)+"','"+duty+"')");
  const duties=duty==="review"?["review","manage"]:duty==="consume"?["consume"]:[];
  for(const right of duties)platform("insert into veni_entitlement.authority values('"+book+"','"+principal+"','"+right+"')");
  connections[duty]="postgresql://"+principal+":"+password+"@127.0.0.1:"+(Number(new URL(localProvider.origin).port)+1)+"/postgres";
}
console.log("Platform bootstrap complete before customer signup: one gateway, client, supplier, book, finite pilot policy, two places and three independent officers.");
const fields={label:null,account_id:null,first_seat:null,second_seat:null,operation:null};
const setup=(u,t,action,fields2={})=>rpc(u.access,"workspace_setup",{target:t,...fields,action,operation:action==="status"?null:randomUUID(),...fields2});
async function officer(duty,action,target){
  const key=randomUUID(), evidence=proof(randomUUID());
  const receipt=await review(connections[duty],action,target,key,evidence);
  assert.equal(await review(connections[duty],action,target,key,evidence),receipt);
  await assert.rejects(review(connections[duty],action,target,key,proof("different")));
  return receipt;
}
const practices=[];
for (const [i,name] of ["Synthetic Meridian Optics","Synthetic Fern Music School"].entries()){
  const practice=await configurePractice(2,{client,name,services:i?["Piano lesson","Theory tutorial"]:["Sight assessment","Lens fitting"],
    async activateOwner(owner,target){
      const initial=await ok(await setup(owner,target,"status"));
      assert.equal(initial.phase,"draft");assert.deepEqual(initial.accounts,[]);
      const form={label:name,operation:randomUUID()};
      const applied=await ok(await setup(owner,target,"apply",form));assert.equal(applied.phase,"verification");
      owner.access=await authorize(client,await signIn(owner));
      assert.deepEqual(await ok(await setup(owner,target,"apply",form)),applied);
      assert.equal((await setup(owner,target,"activate")).ok,false);
      const queue=await review(connections.verify,"list");
      assert.ok(queue.some(row=>row.application===target));
      await assert.rejects(review(connections.consume,"verify",target,randomUUID(),proof("wrong duty")));
      if(!i){
        await officer("verify","reject",target);
        assert.equal((await ok(await setup(owner,target,"status"))).phase,"declined");
        assert.equal((await ok(await setup(owner,target,"resubmit"))).phase,"verification");
      }else{
        assert.equal((await ok(await setup(owner,target,"withdraw"))).phase,"withdrawn");
        await assert.rejects(review(connections.verify,"verify",target,randomUUID(),proof("withdrawn")));
        assert.equal((await ok(await setup(owner,target,"resubmit"))).phase,"verification");
      }
      await officer("verify","verify",target);
      assert.equal((await ok(await setup(owner,target,"status"))).phase,"review");
      await officer("review","approve",target);
      assert.equal((await ok(await setup(owner,target,"status"))).phase,"consumption");
      await officer("consume","consume",target);
      assert.equal((await ok(await setup(owner,target,"status"))).phase,"eligible");
      assert.equal((await ok(await setup(owner,target,"activate"))).phase,"configuration");
    },
    async openReception({owner,target}){
      const {seats}=await ok(await setup(owner,target,"status"));
      assert.equal(seats.length,2);
      assert.equal((await ok(await setup(owner,target,"open",{first_seat:seats[0].id,second_seat:seats[1].id}))).phase,"open");
    }
  });
  practices.push(practice);
}
const [a,b]=practices;
assert.equal((await setup(b.owner,a.target,"status")).ok,false);
async function offer(p,index){
  const args={...p.ids,start_ms:p.day.starts[index]};
  const {review}=await p.call(p.first,"creation_review",args);
  return {...args,review,request_key:randomUUID(),receipt_only:false};
}
function post(p,name,args,headers={}){
  return request("/rest/v1/rpc/reserve_"+name,{method:"POST",headers:{Authorization:"Bearer "+p.first.access,"Content-Type":"application/json",...headers},body:JSON.stringify(args)});
}
async function permit(p,args){
  const result=await ok(await post(p,"desk_dispatch",{target:p.target,command_name:"commit_creation",operation_key:args.request_key,deadline_ms:Date.now()+4500,recovery:false},{"X-Reserve-Installation":gateway}));
  return uuid(result.permit);
}
const commit=(p,args,token)=>post(p,"commit_creation",args,{"X-Reserve-Permit":token});
const originals=await Promise.all(practices.map(async p=>{
  const args=await offer(p,0),token=await permit(p,args);
  const result=await ok(await commit(p,args,token));
  const recovered=await p.call(p.first,"commit_creation",{...args,receipt_only:true});
  assert.deepEqual(recovered,result);
  return {args,result};
}));
const delayed=await offer(a,6),token=await permit(a,delayed);
await officer("review","suspend",a.target);
assert.equal((await commit(a,delayed,token)).ok,false);
assert.deepEqual(await a.call(a.first,"commit_creation",{...originals[0].args,receipt_only:true}),originals[0].result);
assert.equal((await ok(await setup(b.owner,b.target,"status"))).phase,"open");
const other=await offer(b,6);await ok(await commit(b,other,await permit(b,other)));
await officer("review","resume",a.target);
assert.equal((await ok(await setup(a.owner,a.target,"status"))).phase,"open");
await officer("review","revoke",a.target);
assert.equal((await ok(await setup(a.owner,a.target,"status"))).phase,"revoked");
assert.equal(sql("select count(*) from veni_orders.purchase"),"0");
assert.equal(sql("select count(*) from veni_finance.entry"),"0");
console.log("PASS two independently verified organisations, durable drafts, customer registration, new bookings, recovery, independent review, rejection, withdrawal, scoped suspension and revocation. No payments or finance entries.");
