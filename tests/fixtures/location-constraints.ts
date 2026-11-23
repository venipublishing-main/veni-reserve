import type { ConstraintQuery, ConstraintRegistry, ConstraintSource } from "../../app/lib/location-constraints.server.ts";
import type { WorkingPeriod } from "../../app/features/booking/availability.ts";
import type { Interval } from "../../app/lib/occupancy.server.ts";

type Plan = Extract<Awaited<ReturnType<ConstraintRegistry>>, {state:"COMPLETE"}>;
export function fixturePlan(query: ConstraintQuery): Plan {
  return { ...query, state:"COMPLETE", hours:null, capacity:null, requirements:[], resources:{} };
}
export function fixtureSource(q: ConstraintQuery, kind: ConstraintSource["kind"], resourceId: string | null,
  data: readonly Interval[] | readonly (readonly WorkingPeriod[])[]): ConstraintSource {
  return { tenantId:q.tenantId, locationId:q.locationId, serviceId:q.serviceId, kind, resourceId,
    sourceKey:"synthetic-"+(resourceId ?? kind), maxAgeMs:60000,
    read: async query => ({...query,state:"COMPLETE",observedAt:q.evaluatedAt,coverage:{start:q.start,end:q.end},data}) };
}
