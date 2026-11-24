import { authorize, catalogueRecord, createBusiness, fixtureClock, newUser, ok, registerClient, rpc, sql, uuid } from './fixture.mjs';

// All writes use normal caller-token catalogue/schedule RPCs. Only the clock and approved
// OAuth client are injected, in the loopback project guarded by fixture.mjs.
export async function withBusiness(run, sharedClient) {
  const client = sharedClient ?? await registerClient(), owner = await newUser(), token = await authorize(client,owner.token);
  const {target} = await createBusiness(token,'UTC');
  const write = (name,args) => rpc(token,name,{target,...args}).then(ok);
  const record = (kind,key,attrs) => catalogueRecord(token,target,kind,key,attrs);
  const common = {status:'ACTIVE',public_visible:true,sort_order:0};
  const link = (kind,staff_id,service_id,location_id) => record('eligibility','link',{
    kind,staff_id,service_id,location_id,enabled:true,online_bookable_override:null,
    duration_override_minutes:null,buffer_before_override_minutes:null,buffer_after_override_minutes:null,price_override_minor_units:null});
  let revision = 2;
  async function setZone(timezone) {
    await write('save_tenant_business_settings',{expected_revision:revision,display_name:'Synthetic business',timezone,
      default_locale:'en-ZA',default_currency:'ZAR',staff_member_singular:null,staff_member_plural:null});
    revision++;
  }
  try {
    sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select client='"+uuid(client.client_id)+"'::uuid$$");
    fixtureClock('2026-03-01T00:00Z');
    await write('save_booking_defaults',{expected:1,notice:0,horizon:3650});
    const services = [], locations = [], people = [];
    for (const i of [0,1]) {
      const service = record('service','service',{...common,name:'Synthetic service '+i,description:null,category:null,
        duration_minutes:i ? 45 : 30,price_minor_units:null,currency_override:null,price_display:'HIDDEN',
        buffer_before_minutes:i*5,buffer_after_minutes:i*10,min_notice_minutes:null,max_advance_days:null,online_bookable:true});
      const site = record('location','location',{...common,name:'Synthetic site '+i,kind:'PHYSICAL',
        description:null,timezone_override:i ? 'America/New_York' : 'UTC'});
      await service.save(); await site.save(); await link('SERVICE_LOCATION',null,service.id,site.id).save();
      services.push(service); locations.push(site);
    }
    async function addPerson() {
      const index = people.length;
      const person = record('staff','staff',{...common,name:'Synthetic practitioner '+index,public_display_name:null,
        biography:null,online_bookable:true,no_preference_eligible:true,sort_order:index});
      await person.save();
      for (const i of [0,1]) {
        await link('STAFF_SERVICE',person.id,services[i].id,null).save();
        await link('STAFF_LOCATION',person.id,null,locations[i].id).save();
      }
      const week = Array.from({length:7},()=>[{opens:0,closes:720},{opens:780,closes:1440}]);
      await write('save_practitioner_schedule',{practitioner:person.id,expected:0,week});
      people.push(person.id);
      return person.id;
    }
    await run({target,token,client,owner,people,locations,services,write,setZone,addPerson});
  } finally {
    fixtureClock();
    sql("create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select false$$");
  }
}
