import { creationErrors } from "./appointment-creation";
import { moveFailures } from "./appointment-move";

export type SeriesDecision = {
  booking?: string;
  expected?: number;
  original_ms?: number;
  reason?: string;
  minutes: number;
  customer?: string;
  service?: string;
  practitioner?: string;
  location?: string;
  start_ms?: number;
  review?: string;
};
export type SeriesPlan = {
  key: string;
  kind: "create" | "move" | "cancel";
  accepted: boolean;
  timezone: string;
  items: {
    day: string;
    position?: number;
    stopped?: boolean;
    original?: number;
    proposed?: number;
    customer?: string;
    service?: string;
    practitioner?: string;
    location?: string;
    conflict: string | null;
    key: string | null;
    appointment: string | null;
    decision: SeriesDecision | null;
  }[];
};

export const seriesErrors: Record<string, string> = {
  unfinished_creation:
    "Finish or stop the original creation before changing the series.",
  series_settled: "The remaining visits were stopped. Check the saved results.",
  ...creationErrors,
  ...moveFailures,
  series_limit:
    "Choose a shorter period. A series can contain up to eight appointments.",
  empty_series: "Select at least one weekday within the date range.",
  invalid_local_time:
    "This local time is missing or repeated during a clock change.",
  series_overlap: "This time overlaps an earlier visit or its buffers.",
  timezone_changed:
    "The business timezone has changed. Reload and preview again.",
  preserved: "Past or no longer scheduled. Preserved.",
  revision_conflict: "This appointment changed. Check its current details.",
  access_denied: "Workspace access could not be verified.",
};

export function childRequest(
  kind: SeriesPlan["kind"],
  item: SeriesPlan["items"][number],
) {
  if (
    !item.key ||
    !item.decision ||
    item.conflict ||
    item.stopped ||
    item.appointment
  )
    throw Error("unconfirmed");
  const {
    booking,
    expected,
    reason,
    customer,
    service,
    location,
    practitioner,
    start_ms,
    review,
  } = item.decision;
  const request_key = item.key;
  const assignment = { service, location, practitioner, start_ms, review };
  if (kind === "create")
    return {
      path: "creation/commit",
      receipt: "creation/receipt",
      body: { customer, ...assignment, request_key },
    };
  const path =
    "appointments/" +
    booking +
    "/" +
    (kind === "move" ? "reschedule" : "cancel");
  return {
    path,
    receipt: path + "/receipt",
    body: {
      expected,
      request_key,
      ...(kind === "move" ? { move: assignment } : { reason }),
    },
  };
}
