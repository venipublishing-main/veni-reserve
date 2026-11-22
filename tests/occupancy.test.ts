import { describe, expect, it, vi } from "vitest";
import { readOccupancy, occupancyQuery, unconnectedSources, type OccupancyQuery, type OccupancyRegistry,
  type SourceSnapshot } from "../app/lib/occupancy.server";
import { readServiceDay, type ServiceDayQuery } from "../app/lib/practitioner-schedule.server";
import { fixtureOccupancy } from "./fixtures/occupancy";

const id = (n: number) => "22222222-3333-4444-8555-" + String(n).padStart(12, "0");
const query: ServiceDayQuery = {target:id(1), practitioner:id(2), service:id(3), location:id(4), on_date:"2026-11-23", mode:"NAMED"};
const subject = {tenantId:query.target, staffId:query.practitioner};
const first = Date.parse(query.on_date+"T00:00Z"), minute = 60_000;
const at = (m: number) => first + m*minute;
const request: OccupancyQuery = {...subject, start:at(0), end:at(1440), evaluatedAt:first};
const interval = (a: number, b: number) => ({start:at(a), end:at(b)});
const base = {tenant_id:query.target, staff_id:query.practitioner, service_id:query.service, location_id:query.location,
  mode:query.mode, date:query.on_date, eligible:true, online_bookable:true, timezone:"UTC", revision:1,
  periods:[{opens:0,closes:1440}], exclusions:[], duration_minutes:30,buffer_before_minutes:10,buffer_after_minutes:5,
  min_notice_minutes:null,max_advance_days:null, booking_window:{timezone:"UTC",evaluated_at:first,earliest:first,
    latest:at(2879),min_notice_minutes:0,max_advance_days:1}};
const context = {interval:5,occupied:[], earliest:0};
const named = (registry: OccupancyRegistry, patch: object={}) => readServiceDay(async()=>Response.json({...base,...patch}),query,context,registry);
const busy = (a: number, b: number) => fixtureOccupancy(query.target,[{staffId:subject.staffId,...interval(a,b)}]);

function source(key: string, category: SourceSnapshot["category"], patch: Partial<SourceSnapshot>={}) {
  return { ...subject,sourceKey:key,maxAgeMs:1000,
    read:vi.fn(async (q: OccupancyQuery): Promise<SourceSnapshot> => ({ ...q, category,sourceKey:key,
      observedAt:q.evaluatedAt,coverage:{start:q.start,end:q.end},state:"COMPLETE",intervals:[],...patch })) };
}
function calendar(patch: Partial<SourceSnapshot>): OccupancyRegistry {
  return async () => ({...subject, appointment:null, externalCalendars:[source("calendar","external_calendar",patch)]});
}

describe("trusted occupancy",()=>{
  it("records both unconnected categories against the verified subject and absolute request",async()=>{
    const result=await readOccupancy(request,unconnectedSources);
    expect(result.available).toBe(true); expect(result.occupied).toEqual([]);
    expect(result.reports.map(r=>[r.category,r.state,r.tenantId,r.staffId,r.start,r.end])).toEqual(
      ["appointment","external_calendar"].map(c=>[c,"NOT_CONFIGURED",subject.tenantId,subject.staffId,at(0),at(1440)]));
  });
  it.each([
    [520,530,true],[575,585,true],[520,531,false],[574,585,false],[521,580,false],[550,555,false],
  ] as const)("compares candidate [530,575) to [%i,%i)",async(start,end,ok)=>{
    const d=await named(busy(start,end));
    expect(d.check(540)).toMatchObject(ok?{ok:true,start:at(540),serviceEnd:at(570),occupiedStart:at(530),occupiedEnd:at(575)}:{ok:false,reason:"busy"});
    expect(d.list().includes(540)).toBe(ok);
  });
  it("uses each service's resolved duration and buffers",async()=>{
    const registry=busy(560,562);
    expect((await named(registry,{duration_minutes:15,buffer_after_minutes:5})).check(540).ok).toBe(true);
    expect((await named(registry,{duration_minutes:15,buffer_after_minutes:6})).check(540)).toEqual({ok:false,reason:"busy"});
  });
  it("unions overlapping feeds and duplicates while preserving private per-source provenance",async()=>{
    const a=source("canonical","appointment",{intervals:[interval(50,100)]});
    const b=source("B","external_calendar",{intervals:[interval(40,55),interval(40,55)]});
    const c=source("C","external_calendar",{intervals:[interval(95,120),interval(200,215)]});
    for(const feeds of [[b,c],[c,b]]) {
      const data=await readOccupancy(request,async()=>({...subject,appointment:a,externalCalendars:feeds}));
      expect(data.occupied).toEqual([interval(40,120),interval(200,215)].map(i=>({...i,staffId:subject.staffId})));
      expect(data.reports.map(r=>[r.sourceKey,r.intervals.length])).toEqual([["canonical",1],["B",1],["C",2]]);
    }
  });
  it.each([
    [{state:"STALE"},"STALE"], [{observedAt:first-1001},"STALE"], [{state:"UNAVAILABLE"},"UNAVAILABLE"],
    [{state:"INCOMPLETE"},"INCOMPLETE"], [{coverage:interval(1,1440)},"INCOMPLETE"],
    [{coverage:interval(0,1439)},"INCOMPLETE"], [{intervals:[interval(50,49)]},"UNAVAILABLE"],
    [{intervals:[interval(50,50)]},"UNAVAILABLE"], [{observedAt:first+1},"UNAVAILABLE"],
    [{staffId:id(90)},"UNAVAILABLE"], [{tenantId:id(90)},"UNAVAILABLE"], [{sourceKey:"other"},"UNAVAILABLE"],
    [{category:"appointment"},"UNAVAILABLE"], [{start:at(-1)},"UNAVAILABLE"],
    [{state:"NOT_CONFIGURED"},"UNAVAILABLE"], [{intervals:[{start:NaN,end:Infinity}]},"UNAVAILABLE"],
  ] as const)("fails closed for an invalid or unhealthy configured feed %j",async(patch,reason)=>{
    const registry=calendar(patch as Partial<SourceSnapshot>);
    const state=await readOccupancy(request,registry);
    expect(state.available).toBe(false); expect(state.reports.at(-1)?.state).toBe(reason);
    const d=await named(registry);
    expect(d.list()).toEqual([]); expect(d.check(540)).toEqual({ok:false,reason:"occupancy_unavailable"});
  });
  it("preserves verified mirror references privately while canonical and mirrored spans still block once",async()=>{
    const span=interval(530,575), linked={...span,mirrorOfAppointmentId:id(91)};
    const plan: OccupancyRegistry=async()=>({...subject,appointment:source("canonical","appointment",{intervals:[span]}),
      externalCalendars:[source("feed","external_calendar",{intervals:[linked,linked,interval(575,580)]})]});
    const data=await readOccupancy(request,plan);
    expect(data.occupied).toEqual([{...interval(530,580),staffId:subject.staffId}]);
    expect(data.reports[1].mirrors).toEqual([{...span,appointmentId:id(91)}]);
    const outcome=await named(plan);
    expect(outcome.check(540)).toEqual({ok:false,reason:"busy"});
    expect(JSON.stringify(outcome)).not.toContain(id(91));
  });
  it("rejects a foreign binding before querying it and suppresses thrown provider details",async()=>{
    const foreign={...source("private-event-title","external_calendar"),tenantId:id(9)};
    const d=await named(async()=>({...subject,appointment:null,externalCalendars:[foreign]}));
    expect(foreign.read).not.toHaveBeenCalled();
    expect(d.check(540)).toEqual({ok:false,reason:"occupancy_unavailable"});
    const fault=source("secret calendar","external_calendar"); fault.read.mockRejectedValue(new Error("private attendee"));
    const failed=await named(async()=>({...subject,appointment:null,externalCalendars:[fault]}));
    expect(failed.check(540)).toEqual(d.check(540));
    expect(JSON.stringify(failed)).not.toMatch(/secret|attendee|sourceKey|intervals/);
    expect((await named(async()=>{throw Error("registry offline");})).check(540)).toEqual(d.check(540));
  });
  it("ignores request context and projection occupancy arrays",async()=>{
    const forged={...context,occupied:[{...interval(0,1440),staffId:subject.staffId}]};
    const projection={...base,occupied:forged.occupied};
    expect((await readServiceDay(async()=>Response.json(projection),query,forged)).check(540).ok).toBe(true);
    expect((await named(busy(530,575))).check(540)).toEqual({ok:false,reason:"busy"});
  });
  it("queries buffered absolute coverage and keeps full intervals that start before local midnight",async()=>{
    const adapter=source("private","external_calendar",{intervals:[interval(-150,12)]});
    const d=await named(async()=>({...subject,appointment:null,externalCalendars:[adapter]}));
    expect(adapter.read).toHaveBeenCalledWith({...request,start:at(-10),end:at(1439+35)});
    expect(d.check(10)).toEqual({ok:false,reason:"busy"});
    expect(d.check(25).ok).toBe(true);
    expect(d.check(5)).toEqual({ok:false,reason:"outside_staff_hours"});
    expect(d.check(1430)).toEqual({ok:false,reason:"outside_staff_hours"});
  });
  it.each([["2026-03-08","2026-03-08T05:00Z","2026-03-09T04:00Z",120],
    ["2026-11-01","2026-11-01T04:00Z","2026-11-02T05:00Z",60]] as const)(
    "uses the practitioner's actual DST day on %s",async(date,start,end,badMinute)=>{
      const scope=occupancyQuery(subject,date,"America/New_York",first,30,10,5);
      expect(scope).toMatchObject({start:Date.parse(start)-10*minute,end:Date.parse(end)+34*minute});
      const payload={...base,date,timezone:"America/New_York",booking_window:{...base.booking_window,
        timezone:"Asia/Tokyo",evaluated_at:Date.parse(start),earliest:Date.parse(start),latest:Date.parse(end)+86400000}};
      const d=await readServiceDay(async()=>Response.json(payload),{...query,on_date:date},context,
        fixtureOccupancy(query.target,[{staffId:subject.staffId,start:Date.parse(start)-minute,end:Date.parse(start)+20*minute}]));
      expect(d.check(badMinute)).toEqual({ok:false,reason:"invalid_local_time"});
      expect(d.check(10)).toEqual({ok:false,reason:"busy"});
    });
  it("retains negative exception and booking-window precedence on an extra-only shift",async()=>{
    const extra={staff_id:subject.staffId,location_id:null,exception_id:id(8),revision:1,timezone:"UTC",
      local_date:query.on_date,opens:450,closes:650,...interval(450,650)};
    const patch={periods:[],extra_periods:[extra]};
    expect((await named(busy(530,575),patch)).check(540)).toEqual({ok:false,reason:"busy"});
    const absence={staff_id:subject.staffId,location_id:null,exception_id:id(9),revision:1,...interval(530,575)};
    expect((await named(busy(530,575),{...patch,exclusions:[absence]})).check(540)).toEqual({ok:false,reason:"practitioner_absent"});
    for(const [bounds,reason] of [[{earliest:at(545),min_notice_minutes:545},"inside_notice_period"],
      [{latest:at(535)},"beyond_horizon"]] as const) {
      expect((await named(busy(530,575),{...patch,booking_window:{...base.booking_window,...bounds}})).check(540))
        .toEqual({ok:false,reason});
    }
  });
});
