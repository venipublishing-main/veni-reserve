import type { OccupancyQuery, OccupancyRegistry, SourceSnapshot } from "../../app/lib/occupancy.server.ts";

type FixtureInterval = { staffId: string; start: number; end: number };
/** Synthetic adapter only. An unexpected tenant never receives fixture rows. */
export function fixtureOccupancy(tenantId: string, intervals: readonly FixtureInterval[],
  category: SourceSnapshot["category"] = "appointment"): OccupancyRegistry {
  return async subject => {
    if (subject.tenantId !== tenantId) throw new Error("Fixture tenant mismatch");
    const binding = {
      ...subject, sourceKey: "synthetic", maxAgeMs: 0,
      read: async (query: OccupancyQuery): Promise<SourceSnapshot> => ({
        ...query, category, sourceKey: "synthetic", state: "COMPLETE", observedAt: query.evaluatedAt,
        coverage: { start: query.start, end: query.end },
        intervals: intervals.filter(i => i.staffId === query.staffId && i.start < query.end && query.start < i.end),
      }),
    };
    return { ...subject, appointment: category === "appointment" ? binding : null,
      externalCalendars: category === "external_calendar" ? [binding] : [] };
  };
}
