import { describe, expect, it, vi } from "vitest";
import { canonicalAppointmentOccupancy } from "../app/lib/appointment-occupancy.server";
import { readOccupancy } from "../app/lib/occupancy.server";

const query = { tenantId:"tenant",staffId:"staff",start:100,end:200,evaluatedAt:1000 };
const row = { tenant_id:"tenant",staff_id:"staff",from_ms:100,until_ms:200,observed_ms:1010,count:1,
  intervals:[{start:90,end:101,privateDetails:"fixture"}] };
function resolve(body: unknown, status=200) {
  const read=vi.fn(async()=>Response.json(body,{status}));
  return readOccupancy(query,canonicalAppointmentOccupancy(read,10));
}
describe("canonical Appointment occupancy binding",()=>{
  it("accepts complete full-range data, enforces the clock budget and strips other fields",async()=>{
    expect((await resolve(row)).occupied).toEqual([{staffId:"staff",start:90,end:101}]);
    for (const observed_ms of [989,1011]) {
      const result=await resolve({...row,observed_ms});
      expect(result.available).toBe(false);
      expect(result.reports[0].state).toBe("STALE");
    }
  });
  it.each([{tenant_id:"foreign"},{staff_id:"another"},{from_ms:101},{until_ms:199},
    {count:2},{count:0},{intervals:null},{observed_ms:null},{intervals:[{start:90,end:100}]},
    {intervals:[{start:101,end:100}]},{intervals:[{start:101,end:103.5}]}])("fails closed on incomplete or mismatched data %j",async patch=>{
    expect((await resolve({...row,...patch})).available).toBe(false);
  });
  it("never substitutes an unconnected registry on partial, denied or failed reads",async()=>{
    for (const status of [206,403,503]) expect((await resolve(row,status)).available).toBe(false);
    const registry=canonicalAppointmentOccupancy(async()=>{throw Error("private");},10);
    expect((await readOccupancy(query,registry)).reports[0].state).toBe("UNAVAILABLE");
  });
});
