import type { OccupancyQuery, OccupancyRegistry, SourceSnapshot } from "../app/lib/occupancy.server";
import { fixtureOccupancy } from "./fixtures/occupancy";
import { describe, expect, it, vi } from "vitest";
import { readNoPreferenceDay } from "../app/lib/no-preference.server";

const id = (n: number) => "dddddddd-0000-4000-8000-" + String(n).padStart(12,"0");
const query = { target:id(1),service:id(2),location:id(3),on_date:"2026-11-23" };
const first = Date.parse("2026-11-23T00:00Z");
const context = () => ({ earliest:0,interval:15,occupied:[] });
function candidate(staffId: string, sortOrder: number, opens=540) {
  const day = { tenant_id:query.target,service_id:query.service,location_id:query.location,staff_id:staffId,
    date:query.on_date,mode:"NO_PREFERENCE",eligible:true,timezone:"UTC",revision:1,exclusions:[],
    periods:[{opens,closes:630}],duration_minutes:30,buffer_before_minutes:0,buffer_after_minutes:0,
    booking_window:{timezone:"UTC",evaluated_at:first,earliest:first,latest:first+2*86400000-60000,min_notice_minutes:0,max_advance_days:1},
    online_bookable:true,min_notice_minutes:null,max_advance_days:null };
  return { staff_id:staffId, sort_order:sortOrder, timezone:"UTC", days:[day] };
}
const a = candidate(id(4),1), b = candidate(id(5),1,555);
const source = { tenant_id:query.target,service_id:query.service,location_id:query.location,date:query.on_date,
  timezone:"UTC",start:first,end:first+86400000,candidate_count:2,candidates:[b,a] };
const read = (payload: object) => readNoPreferenceDay(async () => Response.json(payload),query,context);
describe("No Preference snapshot", () => {
  it("lists and explains the same unique provisional winner independent of input order", async () => {
    const day = await read(source);
    const reversed = await read({...source,candidates:[a,b]});
    const slots = day.list();
    expect(slots).toEqual(reversed.list());
    for (let minute=539; minute<=630; minute++) {
      const start=first+minute*60000, decision=day.check(start);
      expect(decision).toEqual(reversed.check(start));
      expect(decision.ok).toBe(slots.some(slot=>slot.start===start));
      if (decision.ok) expect(decision.staffId).toBe(id(4));
    }
  });
  it("rejects mixed booking windows across different practitioners", async () => {
    const policy = b.days[0].booking_window;
    for (const patch of [{ earliest: first+1, evaluated_at: first+1 }, { timezone: "Asia/Tokyo" },
      { latest: policy.latest + 86400000, max_advance_days: 2 }]) {
      const changed = { ...b, days: [{ ...b.days[0], booking_window: { ...policy, ...patch } }] };
      await expect(read({ ...source, candidates: [a, changed] })).rejects.toThrow();
    }
  });
  it("keeps named candidate diagnostics when every candidate is busy",async()=>{
    const busy = [a,b].map(row=>({staffId:row.staff_id,start:first,end:first+86400000}));
    const day = await readNoPreferenceDay(async()=>Response.json(source),query,context,fixtureOccupancy(query.target,busy));
    expect(day.list()).toEqual([]);
    const result=day.check(first+555*60000);
    expect(result).toMatchObject({ok:false,reason:"busy"});
    expect(result.candidates.map(c=>c.staffId)).toEqual([id(4),id(5)]);
  });
  it("keeps a healthy alternative available and explains a failed source when all alternatives are blocked",async()=>{
    const empty=fixtureOccupancy(query.target,[]);
    const blocked=fixtureOccupancy(query.target,[{staffId:b.staff_id,start:first,end:first+86400000}]);
    for(const other of [empty,blocked]) {
      const registry: OccupancyRegistry=async subject=>{
        if(subject.staffId===a.staff_id) throw Error("private connection failure");
        return other(subject);
      };
      const day=await readNoPreferenceDay(async()=>Response.json(source),query,context,registry);
      const start=first+555*60000;
      expect(day.check(start)).toMatchObject(other===empty?{ok:true,staffId:b.staff_id}:{ok:false,reason:"occupancy_unavailable"});
      expect(day.list().some(slot=>slot.start===start)).toBe(other===empty);
    }
  });
  it("supplies per-practitioner grid intervals and preserves differently anchored starts",async()=>{
    const day=await readNoPreferenceDay(async()=>Response.json(source),query,({staffId})=>({
      ...context(),interval:staffId===a.staff_id?30:15,
    }));
    expect(day.list().map(s=>[(s.start-first)/60000,s.staffId])).toEqual([
      [540,a.staff_id],[555,b.staff_id],[570,a.staff_id],[585,b.staff_id],[600,a.staff_id],
    ]);
  });
  it.each([{tenant_id:id(9)},{service_id:id(9)},{location_id:id(9)},{date:"2026-11-22"},
    {timezone:"Invalid/Zone"},{start:first+3600000},{end:first+86400001},{candidate_count:1},{candidates:null},
    {candidates:[a,a]},{candidates:[a,{...b,sort_order:-1}]},{candidates:[a,{...b,days:[]}]},
    {candidates:[a,{...b,days:[...b.days,...b.days]}]},{candidates:[a,{...b,timezone:"Asia/Tokyo"}]},
    ...[{eligible:false},{mode:"NAMED"},{service_id:id(9)},{staff_id:a.staff_id},{date:"2026-11-24"},
      {duration_minutes:0},{revision:0},{periods:[{opens:10,closes:30},{opens:20,closes:40}]},
      {exclusions:[{}]}].map(patch=>({candidates:[a,{...b,days:[{...b.days[0],...patch}]}]})),
  ])("rejects an invalid or incomplete projection %j",async patch=>{
    await expect(read({...source,...patch})).rejects.toThrow();
  });
  it("reads one buffered absolute snapshot for both practitioner dates in the requested location day",async()=>{
    const timezone="Asia/Tokyo";
    const d={...a.days[0],timezone,periods:[{opens:0,closes:1440}]};
    const row={...a,timezone,days:[d,{...d,date:"2026-11-24"}]};
    const sourceRead=vi.fn(async (q: OccupancyQuery): Promise<SourceSnapshot> =>({...q,category:"external_calendar",sourceKey:"z",state:"COMPLETE",observedAt:q.evaluatedAt,
        coverage:{start:q.start,end:q.end},intervals:[]}));
    const registry: OccupancyRegistry=vi.fn(async subject=>({...subject,appointment:null,
      externalCalendars:[{...subject,sourceKey:"z",maxAgeMs:0,read:sourceRead}]}));
    const day=await readNoPreferenceDay(async()=>Response.json({...source,candidate_count:1,candidates:[row]}),query,context,registry);
    expect(day.list().length).toBeGreaterThan(0);
    expect(registry).toHaveBeenCalledTimes(1);
    expect(sourceRead).toHaveBeenCalledTimes(1);
    expect(sourceRead.mock.calls[0][0]).toMatchObject({start:Date.parse("2026-11-22T15:00Z"),end:Date.parse("2026-11-24T15:29Z")});
  });
  it("rejects conflicting rule or revision data across the same practitioner's local dates",async()=>{
    const day = {...a.days[0],timezone:"Asia/Tokyo"};
    for (const patch of [{duration_minutes:60},{revision:2}]) {
      const next = {...day,date:"2026-11-24",...patch};
      await expect(read({...source,candidate_count:1,candidates:[{...a,timezone:day.timezone,days:[day,next]}]})).rejects.toThrow();
    }
  });
  it("refuses repeated practitioner wall times even when the requested absolute instant is known",async()=>{
    const date="2026-11-01", start=Date.parse(date+"T04:00Z"), end=Date.parse("2026-11-02T05:00Z");
    const zone="America/New_York";
    const day={...a.days[0],date,timezone:zone,booking_window:{...a.days[0].booking_window,timezone:zone,evaluated_at:start,earliest:start,latest:end+86400000-60000},periods:[{opens:0,closes:1440}]};
    const result=await readNoPreferenceDay(async()=>Response.json({...source,date,timezone:zone,start,end,
      candidate_count:1,candidates:[{...a,timezone:zone,days:[day]}]}),{...query,on_date:date},context);
    const starts=result.list().map(s=>s.start);
    for (const stamp of ["2026-11-01T05:30Z","2026-11-01T06:30Z"]) {
      expect(result.check(Date.parse(stamp))).toMatchObject({ok:false,reason:"invalid_local_time"});
      expect(starts).not.toContain(Date.parse(stamp));
    }
    expect(result.check(end)).toMatchObject({ok:false,reason:"invalid_local_time"});
  });
});
