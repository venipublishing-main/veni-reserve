import { record } from "./practitioner-schedule.server.ts";
import { validInterval, type Interval, type OccupancyQuery, type OccupancyRegistry, type SourceSnapshot } from "./occupancy.server.ts";

type RpcArgs = { target: string; practitioner: string; from_ms: number; until_ms: number };
type Read = (args: RpcArgs) => Promise<Response>;

/** Compose the canonical source with the user's Reserve RPC transport. This local
 * configuration has no enabled external calendars. No read error disables the binding. */
export function canonicalAppointmentOccupancy(read: Read, maxAgeMs: number): OccupancyRegistry {
  const sourceKey = "reserve.appointments";
  return async subject => ({
    ...subject, externalCalendars: [],
    appointment: { ...subject, sourceKey, maxAgeMs,
      async read(query: OccupancyQuery): Promise<SourceSnapshot> {
        const stamp = { ...query, category: "appointment" as const, sourceKey };
        const unavailable = { ...stamp, state: "UNAVAILABLE" as const };
        if (query.tenantId !== subject.tenantId || query.staffId !== subject.staffId || !validInterval(query)) return unavailable;
        try {
          const response = await read({ target: subject.tenantId, practitioner: subject.staffId,
            from_ms: query.start, until_ms: query.end });
          if (response.status !== 200) return unavailable;
          const row: unknown = await response.json();
          if (!record(row) || row.tenant_id !== subject.tenantId || row.staff_id !== subject.staffId ||
            row.from_ms !== query.start || row.until_ms !== query.end || !Array.isArray(row.intervals) ||
            row.count !== row.intervals.length || typeof row.observed_ms !== "number" || !Number.isSafeInteger(row.observed_ms))
            return unavailable;
          if (Math.abs(row.observed_ms - query.evaluatedAt) > maxAgeMs) return {...stamp, state:"STALE"};
          const intervals: Interval[] = [];
          for (const span of row.intervals) {
            if (!record(span) || typeof span.start !== "number" || typeof span.end !== "number") return unavailable;
            const range = {start:span.start,end:span.end};
            if (!validInterval(range) || range.end <= query.start || range.start >= query.end) return unavailable;
            intervals.push(range);
          }
          // M3's freshness watermark cannot postdate its DB evaluation clock. The second
          // authorised statement can be newer, but only within the configured clock budget.
          return {...stamp, state:"COMPLETE", observedAt:Math.min(row.observed_ms,query.evaluatedAt),
            coverage:{start:query.start,end:query.end}, intervals};
        } catch {
          return unavailable;
        }
      },
    },
  });
}
