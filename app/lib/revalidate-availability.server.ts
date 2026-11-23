import { readNoPreferenceDay, type NoPreferenceQuery } from "./no-preference.server.ts";
import { readServiceDay, type ServiceDayQuery, type ServiceDayContext } from "./practitioner-schedule.server.ts";
import type { OccupancyRegistry } from "./occupancy.server.ts";
import type { ConstraintRegistry } from "./location-constraints.server.ts";

export type Proposal = NoPreferenceQuery & {
  start: number;
  selection: { mode: "NAMED"; practitioner: string } | { mode: "NO_PREFERENCE" };
};

/** Inject caller-token RPCs and operational configuration at the server composition boundary. */
export type AvailabilityAuthority = {
  named: (query: ServiceDayQuery) => Promise<Response>;
  aggregate: (query: NoPreferenceQuery) => Promise<Response>;
  grid: (key: { staffId: string; date: string }) => ServiceDayContext;
  occupancy: OccupancyRegistry;
  constraints: ConstraintRegistry;
};

function minuteOnDate(start: number, date: string, timezone: string) {
  const format = new Intl.DateTimeFormat("en-CA", {timeZone:timezone, year:"numeric", month:"2-digit",
    day:"2-digit", hour:"2-digit", minute:"2-digit", hourCycle:"h23"});
  const parts = Object.fromEntries(format.formatToParts(start).map(p => [p.type,p.value]));
  return [parts.year,parts.month,parts.day].join("-") === date ? Number(parts.hour)*60 + Number(parts.minute) : -1;
}

/** Fresh observation only. The winner and occupied bounds are provisional. */
export async function revalidateAvailability(proposal: Proposal, authority: AvailabilityAuthority) {
  const { target, service, location, on_date, start, selection } = proposal;
  const query = { target, service, location, on_date };
  const invalidTime = { ok:false, reason:"invalid_local_time" } as const;
  if (!Number.isSafeInteger(start) || start % 60_000 !== 0 || !Number.isFinite(new Date(start).getTime())) return invalidTime;
  try {
    if (typeof authority.occupancy !== "function" || typeof authority.constraints !== "function" ||
      typeof authority.grid !== "function") throw new Error();
    if (selection.mode === "NAMED") {
      const staffId = selection.practitioner;
      const day = await readServiceDay(authority.named,{...query, practitioner:staffId, mode:"NAMED"},
        () => authority.grid({staffId,date:on_date}),authority.occupancy,authority.constraints);
      if (!day.eligible) return {ok:false, reason:day.reason} as const;
      const minute = minuteOnDate(start,on_date,day.timezone);
      if (minute < 0) return invalidTime;
      const decision = day.check(minute);
      if (!decision.ok) return decision;
      return decision.start === start ? {...decision, staffId} : invalidTime;
    }
    if (selection.mode !== "NO_PREFERENCE") throw new Error();
    const day = await readNoPreferenceDay(authority.aggregate,query,authority.grid,authority.occupancy,authority.constraints);
    const result = day.check(start);
    if (!result.ok) return {ok:false, reason:result.reason} as const;
    const winner = result.candidates.find(c => c.staffId === result.staffId)?.decision;
    if (!winner?.ok) throw new Error();
    return {...winner, staffId:result.staffId};
  } catch {
    // Transport, permission and invalid-projection failures have the same private boundary.
    return {ok:false, reason:"availability_unavailable"} as const;
  }
}
