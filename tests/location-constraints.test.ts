import { describe, expect, it, vi } from "vitest";
import { readServiceDay, type ServiceDayQuery } from "../app/lib/practitioner-schedule.server";
import { readNoPreferenceDay } from "../app/lib/no-preference.server";
import { resolveConstraints, type ConstraintQuery, type ConstraintRegistry, type ConstraintSource } from "../app/lib/location-constraints.server";
import { fixturePlan, fixtureSource } from "./fixtures/location-constraints";
import { fixtureOccupancy } from "./fixtures/occupancy";
import type { OccupancyRegistry } from "../app/lib/occupancy.server";

const id = (n:number) => "bbbbb000-1111-4222-8333-"+String(n).padStart(12,"0");
const key: ServiceDayQuery={target:id(1),service:id(2),location:id(3),practitioner:id(4),on_date:"2026-11-23",mode:"NAMED"};
const first=Date.parse(key.on_date+"T00:00Z"), min=60000, at=(m:number)=>first+m*min;
const q: ConstraintQuery={tenantId:key.target,serviceId:key.service,locationId:key.location,start:at(-10),end:at(1474),
  timezone:"UTC",evaluatedAt:first};
const policy={timezone:"UTC",evaluated_at:first,earliest:first,latest:at(2879),min_notice_minutes:0,max_advance_days:1};
const base={tenant_id:key.target,service_id:key.service,location_id:key.location,staff_id:key.practitioner,
  date:key.on_date,mode:key.mode,eligible:true,online_bookable:true,timezone:"UTC",revision:1,
  periods:[{opens:0,closes:1440}],exclusions:[],duration_minutes:30,buffer_before_minutes:10,buffer_after_minutes:5,
  min_notice_minutes:null,max_advance_days:null,booking_window:policy};
const forged={interval:5,locationPeriods:[],requirements:[],resources:{}};
const named=(constraints?:ConstraintRegistry,patch:object={},occupancy?:OccupancyRegistry)=>
  readServiceDay(async()=>Response.json({...base,...patch}),key,forged,occupancy,constraints);
const opens=(opens:number,closes:number)=>({opens,closes});
const span=(a:number,b:number)=>({start:at(a),end:at(b)});
const hours=(periods:ReturnType<typeof opens>[]): ConstraintRegistry=>async query=>({...fixturePlan(query),
  hours:fixtureSource(query,"location_hours",null,Array.from({length:7},()=>periods))});
const room=id(8), other=id(9);
const fixed=(intervals:ReturnType<typeof span>[]): ConstraintRegistry=>async query=>({...fixturePlan(query),
  requirements:[{fixed:room}],resources:{[room]:fixtureSource(query,"resource_capacity",room,intervals)}});
const decision=(reason:string)=>({ok:false,reason});

describe("Location hours and capacity",()=>{
  it("keeps ordinary Locations unrestricted and ignores caller Location hours",async()=>{
    expect((await named()).check(540).ok).toBe(true);
    const wide={...forged,locationPeriods:[opens(0,1440)]};
    const day=await readServiceDay(async()=>Response.json(base),key,wide,undefined,hours([]));
    expect(day.check(540)).toEqual(decision("outside_location_hours"));
  });
  it("fits duration and both buffers across adjacency, rejecting a real gap or early closing",async()=>{
    const d=await named(hours([opens(550,575),opens(530,550),opens(650,710)]));
    expect(d.check(540).ok).toBe(true); expect(d.list()).toContain(540);
    expect(d.check(545)).toEqual(decision("outside_location_hours"));
    expect(d.check(535)).toEqual(decision("outside_location_hours"));
    expect(d.check(665).ok).toBe(true);
    expect((await named(hours([opens(530,550),opens(551,575)]))).check(540)).toEqual(decision("outside_location_hours"));
    expect((await named(hours([opens(0,1440)]),{periods:[]})).list()).toEqual([]);
  });
  it("uses the Location's civil date and weekday across a practitioner midnight",async()=>{
    const week=Array.from({length:7},(_,i)=>i===0?[opens(1130,1210)]:[]);
    const registry:ConstraintRegistry=async q=>({...fixturePlan(q),hours:fixtureSource(q,"location_hours",null,week)});
    const d=await named(registry,{booking_window:{...policy,timezone:"America/New_York"}});
    expect(d.check(10).ok).toBe(true); expect(d.check(50)).toEqual(decision("outside_location_hours"));
  });
  it.each([["2026-03-08","06:00","07:00"],["2026-11-01","05:00","06:00"]] as const)(
    "conservatively resolves Location hours through the %s transition",async(date,early,late)=>{
      const utc=Date.parse(date+"T00:00Z");
      const query={...q,timezone:"America/New_York",start:utc,end:utc+2*86400000,evaluatedAt:utc};
      const check=await resolveConstraints(query,[key.practitioner],hours([opens(60,240)]));
      const times=[early,late].map(t=>Date.parse(date+"T"+t+"Z"));
      if (date.includes("-03-")) {
        expect(check(key.practitioner,times[0],times[0]+min)).toBeNull();
        expect(check(key.practitioner,times[1],times[1]+min)).toBeNull();
        expect(check(key.practitioner,times[0]+55*min,times[1]+5*min)).toBe("outside_location_hours");
      } else {
        for (const start of times) expect(check(key.practitioner,start,start+min)).toBe("outside_location_hours");
        expect(check(key.practitioner,times[1]+60*min,times[1]+61*min)).toBeNull();
      }
    });
  it("enforces explicit Location capacity and distinguishes unknown capacity",async()=>{
    const registry:ConstraintRegistry=async q=>({...fixturePlan(q),capacity:fixtureSource(q,"location_capacity",null,[span(574,610)])});
    expect((await named(registry)).check(540)).toEqual(decision("location_capacity_busy"));
    const missing:ConstraintRegistry=async q=>({...fixturePlan(q),capacity:{...fixtureSource(q,"location_capacity",null,[]),read:undefined}});
    expect((await named(missing)).check(540)).toEqual(decision("location_capacity_unavailable"));
  });
  it("keeps M3 closures, absences, notice, horizon and practitioner source failures ahead of new constraints",async()=>{
    const extra={staff_id:key.practitioner,location_id:null,exception_id:id(10),revision:1,timezone:"UTC",local_date:key.on_date,
      opens:450,closes:650,...span(450,650)};
    const closure={staff_id:null,location_id:key.location,exception_id:id(11),revision:1,...span(530,575)};
    const patch={periods:[],extra_periods:[extra]};
    expect((await named(hours([]),patch)).check(540)).toEqual(decision("outside_location_hours"));
    expect((await named(hours([]),{...patch,exclusions:[closure]})).check(540)).toEqual(decision("location_closed"));
    expect((await named(hours([]),{...patch,exclusions:[{...closure,staff_id:key.practitioner,location_id:null}]})).check(540)).toEqual(decision("practitioner_absent"));
    for(const [timing,reason] of [[{earliest:at(545),min_notice_minutes:545},"inside_notice_period"],[{latest:at(535)},"beyond_horizon"]] as const)
      expect((await named(hours([]),{...patch,booking_window:{...policy,...timing}})).check(540)).toEqual(decision(reason));
    expect((await named(hours([]),patch,async()=>{throw Error("offline");})).check(540)).toEqual(decision("occupancy_unavailable"));
    expect((await named(hours([]),patch,fixtureOccupancy(key.target,[{staffId:key.practitioner,...span(530,575)}]))).check(540)).toEqual(decision("busy"));
  });
});

describe("fixed single-capacity Resources",()=>{
  it.each([[at(520),at(530),true],[at(575),at(590),true],[at(520),at(530)+1,false],[at(575)-1,at(590),false],
    [at(550),at(554),false],[at(-60),at(550),false]] as const)("checks half-open Resource occupancy %s..%s",async(start,end,allowed)=>{
    const d=await named(fixed([{start,end}]));
    expect(d.check(540)).toMatchObject(allowed?{ok:true}:decision("resource_busy")); expect(d.list().includes(540)).toBe(allowed);
  });
  it("unions duplicate, overlapping and reversed-order records without suppressing adjacent starts",async()=>{
    const rows=[span(530,545),span(540,570),span(530,545)];
    const original=await named(fixed(rows)), reversed=await named(fixed([...rows].reverse()));
    expect(original.list()).toEqual(reversed.list()); expect(original.check(540)).toEqual(decision("resource_busy"));
    expect(original.check(580).ok).toBe(true);
    expect(JSON.stringify(original.check(540))).not.toContain(room);
  });
  it.each(["STALE","UNAVAILABLE","INCOMPLETE","NOT_CONFIGURED","missing","expired","partial","malformed","wrong request","wrong ID","foreign tenant","foreign location","foreign service","wrong source"])(
    "fails closed for an enabled Resource with %s data",async fault=>{
      const registry:ConstraintRegistry=async q=>{
        const source=fixtureSource(q,"resource_capacity",room,[]);
        const read=source.read!;
        source.read=async request=>{
          const row=await read(request);
          const patch:Record<string,object>={expired:{observedAt:q.evaluatedAt-60001},partial:{coverage:{start:q.start+1,end:q.end}},
            malformed:{data:[span(540,530)]},"wrong request":{end:q.end-1},"wrong ID":{resourceId:other},
            "foreign tenant":{tenantId:id(30)},"foreign location":{locationId:id(31)},"foreign service":{serviceId:id(32)},
            "wrong source":{sourceKey:"foreign"}};
          return {...row,...(patch[fault]??{state:fault})} as typeof row;
        };
        return {...fixturePlan(q),requirements:[{fixed:room}],resources:fault==="missing"?{}:{[room]:source}};
      };
      const d=await named(registry); expect(d.list()).toEqual([]); expect(d.check(540)).toEqual(decision("resource_unavailable"));
    });
  it("refuses foreign bindings before reading; an unverified plan or malformed week never means open",async()=>{
    const spy=vi.fn();
    const bad:ConstraintRegistry=async q=>({...fixturePlan(q),requirements:[{fixed:room}],resources:{
      [room]:{...fixtureSource(q,"resource_capacity",room,[]),tenantId:id(30),read:spy}}});
    expect((await named(bad)).check(540)).toEqual(decision("resource_unavailable")); expect(spy).not.toHaveBeenCalled();
    expect((await named(async q=>({...fixturePlan(q),serviceId:other}))).check(540)).toEqual(decision("constraints_unavailable"));
    expect((await named(async()=>{throw Error("private registry details");})).check(540)).toEqual(decision("constraints_unavailable"));
    expect((await named(hours([opens(700,500)]))).check(540)).toEqual(decision("location_hours_unavailable"));
    expect((await named(async q=>({...fixturePlan(q),requirements:[{assignments:{}}]}))).check(540)).toEqual(decision("resource_unavailable"));
  });
  it("requires every enabled Resource and gives an unhealthy requirement deterministic precedence",async()=>{
    const occupied=fixtureSource(q,"resource_capacity",room,[span(530,575)]);
    const offline=fixtureSource(q,"resource_capacity",other,[]);
    offline.read=async request=>({...request,state:"UNAVAILABLE"});
    for (const order of [[room,other],[other,room]]) {
      const registry:ConstraintRegistry=async q=>({...fixturePlan(q),requirements:order.map(fixed=>({fixed})),
        resources:{[room]:occupied,[other]:offline}});
      expect((await named(registry)).check(540)).toEqual(decision("resource_unavailable"));
    }
  });
  it("requires complete, current configuration even when the last known plan was unconstrained",async()=>{
    for(const state of ["STALE","INCOMPLETE","UNAVAILABLE"] as const) {
      expect((await named(async q=>({...q,state}))).check(540)).toEqual(decision("constraints_unavailable"));
    }
    const spy=vi.fn();
    const unused:ConstraintRegistry=async q=>({...fixturePlan(q),resources:{[room]:{
      ...fixtureSource(q,"resource_capacity",room,[]),read:spy}}});
    expect((await named(unused)).check(540).ok).toBe(true); expect(spy).not.toHaveBeenCalled();
  });
  it("reads a shared Resource once for the roster and retains genuinely independent assigned capacity",async()=>{
    const second=id(5);
    const aggregate={tenant_id:key.target,service_id:key.service,location_id:key.location,date:key.on_date,timezone:"UTC",
      start:first,end:at(1440),candidate_count:2,candidates:[second,key.practitioner].map(staff_id=>({staff_id,
        timezone:"UTC",sort_order:0,days:[{...base,staff_id,mode:"NO_PREFERENCE"}]}))};
    const query={target:key.target,service:key.service,location:key.location,on_date:key.on_date};
    for(const independent of [false,true]){
      const calls:string[]=[];
      const registry:ConstraintRegistry=async q=>{
        const resource=(rid:string):ConstraintSource=>{
          const binding=fixtureSource(q,"resource_capacity",rid,rid===room?[span(530,575)]:[]);
          return {...binding,read:async request=>{calls.push(rid);return binding.read!(request);}};
        };
        return {...fixturePlan(q),requirements:[{assignments:{[key.practitioner]:room,[second]:independent?other:room}}],
          resources:{[room]:resource(room),[other]:resource(other)}};
      };
      const d=await readNoPreferenceDay(async()=>Response.json(aggregate),query,()=>forged,undefined,registry);
      expect(d.check(at(540))).toMatchObject(independent?{ok:true,staffId:second}:decision("resource_busy"));
      expect(d.list().find(s=>s.start===at(540))?.staffId).toBe(independent?second:undefined);
      expect(d.check(at(585))).toMatchObject({ok:true,staffId:key.practitioner});
      expect(calls.sort()).toEqual(independent?[room,other]:[room]);
    }
  });
});
