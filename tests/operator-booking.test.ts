import { describe, expect, it, vi } from "vitest";
import { submitOperatorBooking, type OperatorBooking } from "../app/lib/operator-booking.server";
const id="21e74c57-8c81-436f-afb0-08d9f3593013";
const request:OperatorBooking={target:id,service:id,location:id,start_ms:1800000,selection:"NAMED",practitioner:id,
  customer:id,request_key:id};
const receipt={appointment_id:id,staff_id:id,booking_ref:"VR-TEST",start_ms:request.start_ms};
describe("operator booking result and retries",()=>{
  it("sends only proposal fields and retries a rolled back serialisation with the identical key",async()=>{
    const invoke=vi.fn().mockResolvedValueOnce(Response.json({code:"40001"},{status:500}))
      .mockResolvedValueOnce(Response.json({...receipt,notes:"private"}));
    const payload={...request,duration_minutes:1,actor:id};
    expect(await submitOperatorBooking(invoke,payload)).toEqual({ok:true,receipt});
    expect(invoke.mock.calls).toEqual([[request],[request]]);
  });
  it("bounds contention retries and reports an uncertain response without creating another request",async()=>{
    const busy=vi.fn(async()=>Response.json({code:"40P01"},{status:500}));
    expect(await submitOperatorBooking(busy,request)).toEqual({ok:false,reason:"retry_exhausted"});
    expect(busy).toHaveBeenCalledTimes(3);
    for (const transport of [async()=>{throw Error("connection lost");},async()=>Response.json({}),async()=>Response.json({...receipt,start_ms:0})]) {
      const fn=vi.fn(transport);expect(await submitOperatorBooking(fn,request)).toEqual({ok:false,reason:"outcome_unknown"});
      expect(fn).toHaveBeenCalledOnce();
    }
  });
});
