import { record, uuid } from "./practitioner-schedule.server.ts";

type Common = {target:string; service:string; location:string; start_ms:number; customer:string; request_key:string};
export type OperatorBooking = Common & ({selection:"NAMED"; practitioner:string} | {selection:"NO_PREFERENCE"; practitioner:null});
type Receipt = {appointment_id:string; booking_ref:string; staff_id:string; start_ms:number};

const failures = ["unauthorized","invalid_input","subject_unavailable","required_source_unavailable","policy_unavailable",
  "operating_envelope","ineligible","unavailable_start","booking_window","capacity_conflict","idempotency_conflict","transaction_unavailable","offer_changed","evidence_required","reviewed_creation_required"] as const;
type Failure = typeof failures[number] | "retry_exhausted" | "outcome_unknown";

/** Invoke only the operator booking RPC using the verified user's transport. Retain
 * this exact request/key to reconcile an ambiguous response. No automatic new-key retry. */
export async function submitOperatorBooking(call:(args:OperatorBooking)=>Promise<Response>, proposal:OperatorBooking):
  Promise<{ok:true;receipt:Receipt} | {ok:false;reason:Failure}> {
  const {target,service,location,start_ms,customer,request_key,selection,practitioner}=proposal;
  const args={target,service,location,start_ms,customer,request_key,selection,practitioner} as OperatorBooking;
  for (let attempt=0; attempt<3; attempt++) {
    try {
      const response=await call(args);
      const body:unknown=await response.json();
      if (!record(body)) return {ok:false,reason:"outcome_unknown"};
      if (response.ok) {
        if (!uuid(body.appointment_id) || !uuid(body.staff_id) || typeof body.booking_ref!=="string" || body.start_ms!==start_ms)
          return {ok:false,reason:"outcome_unknown"};
        return {ok:true,receipt:{appointment_id:body.appointment_id,staff_id:body.staff_id,booking_ref:body.booking_ref,start_ms}};
      }
      if (body.code==="40001" || body.code==="40P01") continue;
      if (response.status===401 || response.status===403) return {ok:false,reason:"unauthorized"};
      const reason=failures.find(value=>value===body.message);
      return {ok:false,reason:reason ?? "outcome_unknown"};
    } catch {
      return {ok:false,reason:"outcome_unknown"};
    }
  }
  return {ok:false,reason:"retry_exhausted"};
}
