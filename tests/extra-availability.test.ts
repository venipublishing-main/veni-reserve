import { describe, it, expect } from "vitest";
import { practitionerDay, type ExtraWorkingPeriod } from "../app/features/booking/availability";
import { readAvailabilityDay } from "../app/lib/practitioner-schedule.server";

const date = "2026-11-23";
const at = (minute: number) => Date.parse(date + "T00:00Z") + minute * 60_000;
const extra = (opens: number, closes: number): ExtraWorkingPeriod =>
  ({ date, timezone: "UTC", opens, closes, start: at(opens), end: at(closes) });
const base = { date, timezone: "UTC", staffId: "staff", staffPeriods: [{ opens: 540, closes: 615 }],
  interval: 20, earliest: 0, durationMinutes: 10, bufferBeforeMinutes: 0, bufferAfterMinutes: 0, occupied: [] };
const absent = { kind: "practitioner_absent" as const, start: at(580), end: at(600) };
const closed = { kind: "location_closed" as const, start: at(580), end: at(620) };
describe("extra working periods", () => {
  it("unions coverage but keeps the original grids, scoped to their own periods", () => {
    const early = extra(505,570), late = extra(615,680), overlap = extra(599,635);
    const d = practitionerDay({ ...base, extraPeriods: [early,late,overlap,late] });
    const reverse = practitionerDay({ ...base, extraPeriods: [overlap,late,early] });
    const starts = d.list();
    expect(starts).toEqual([505,525,540,545,560,565,580,599,600,615,619,635,655]);
    expect(starts).toEqual(reverse.list());
    for(let minute=500;minute<=680;minute++) {
      expect(d.check(minute)).toEqual(reverse.check(minute));
      expect(d.check(minute).ok).toBe(starts.includes(minute));
    }
    expect(d.check(585)).toEqual({ok:false,reason:"off_grid"});
  });
  it("fits a service and both buffers across exact adjacency, denies a one-minute gap", () => {
    const input = { ...base, durationMinutes: 35, bufferBeforeMinutes: 5, bufferAfterMinutes: 10 };
    expect(practitionerDay({ ...input, extraPeriods:[extra(615,645)] }).check(600)).toMatchObject({
      ok:true,occupiedStart:at(595),occupiedEnd:at(645),
    });
    for (const shifted of [extra(616,650),extra(615,644)]) {
      expect(practitionerDay({ ...input,extraPeriods:[shifted] }).check(600)).toEqual({ok:false,reason:"outside_staff_hours"});
    }
  });
  it("applies scope, ordered negatives, busy occupancy and exact boundaries to added hours", () => {
    const input = {...base,staffPeriods:[],extraPeriods:[extra(540,660)]};
    const d=practitionerDay({...input,exclusions:[closed,absent]});
    expect(d.check(580)).toEqual({ok:false,reason:"practitioner_absent"});
    expect(d.check(600)).toEqual({ok:false,reason:"location_closed"});
    expect(d.check(620).ok).toBe(true);
    expect(practitionerDay({...input,locationPeriods:[]}).check(580)).toEqual({ok:false,reason:"outside_location_hours"});
    expect(practitionerDay({...input,earliest:at(581)}).check(580)).toEqual({ok:false,reason:"inside_notice_period"});
    expect(practitionerDay({...input,latest:at(579)}).check(580)).toEqual({ok:false,reason:"beyond_horizon"});
    const busy = {staffId:"staff",start:at(590),end:at(600)};
    expect(practitionerDay({...input,bufferAfterMinutes:1,occupied:[busy]}).check(580)).toEqual({ok:false,reason:"busy"});
    expect(practitionerDay({...input,occupied:[busy]}).check(580).ok).toBe(true);
  });
  it("uses the original anchor when a cross-zone extra spans practitioner midnight", () => {
    const p={...extra(0,60),date:"2026-11-22",timezone:"America/New_York",opens:1115,closes:1200,
      start:at(-25),end:at(60)};
    expect(practitionerDay({...base,staffPeriods:[],extraPeriods:[p]}).list()).toEqual([15,35]);
  });
  it.each([{start:at(541)}, {end:at(599)}, {timezone:"invalid/timezone"}, {opens:540.5}, {closes:0}])(
    "fails closed when the pinned window is inconsistent %j", patch => {
      const d=practitionerDay({...base,extraPeriods:[{...extra(540,600),...patch}]});
      expect(d.list()).toEqual([]); expect(d.check(560)).toMatchObject({ok:false,reason:"invalid_configuration"});
    });
  const query = {target:"tenant",practitioner:"staff",location:"office",on_date:date};
  const projection = {tenant_id:"tenant",staff_id:"staff",location_id:"office",date,timezone:"UTC",revision:0,periods:[],exclusions:[]};
  it("ignores timing grants outside the authoritative response including on legacy reads",async()=>{
    const untrusted={...base,extraPeriods:[extra(0,1440)]};
    const d=await readAvailabilityDay(async()=>Response.json(projection),query,untrusted);
    expect(d.list()).toEqual([]);
  });
  it.each([null,{},[{}],[{staff_id:"other",location_id:null}], [{...extra(540,600),staff_id:"staff",location_id:"office"}]])(
    "rejects malformed positive projection %j",async value=>{
      await expect(readAvailabilityDay(async()=>Response.json({...projection,extra_periods:value}),query,base)).rejects.toThrow();
    });
});
