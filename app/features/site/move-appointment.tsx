import { useEffect, useState } from "react";
import type { Detail } from "../../lib/appointment-detail";
import { confirmations } from "../../lib/today-agenda";
import {
  projectMoveDay,
  projectMovePractitioners,
  validMoveDate,
  moveFailures,
  type Move,
  type MoveDay,
} from "../../lib/appointment-move";
import { useWorkspaceRequest } from "./workspace-request";

function when(ms: number, zone: string) {
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: zone,
    timeZoneName: "shortOffset",
  }).format(ms);
}

export function MoveAppointment({
  canSelect,
  tenant,
  booking,
  detail,
  commit,
  dismiss,
}: {
  canSelect: boolean;
  tenant: string;
  booking: string;
  detail: Detail;
  commit: (move: Move) => void;
  dismiss: () => void;
}) {
  const request = useWorkspaceRequest();
  const [destination, setDestination] = useState<string | null>(null);
  const [roster, setRoster] = useState<ReturnType<
    typeof projectMovePractitioners
  > | null>(null);
  const [rosterError, setRosterError] = useState(false);
  const prefix =
    "/api/workspace/tenants/" + tenant + "/appointments/" + booking;
  useEffect(() => {
    if (!canSelect) return;
    const controller = new AbortController();
    async function readRoster() {
      try {
        const response = await request(
          prefix + "/move-practitioners?revision=" + detail.revision,
          { signal: controller.signal },
        );
        if (!response.ok) throw Error("Practitioner choices unavailable");
        const value = projectMovePractitioners(
          await response.json(),
          detail.revision,
        );
        if (!controller.signal.aborted) {
          setRoster(value);
          setRosterError(false);
        }
      } catch {
        if (!controller.signal.aborted) setRosterError(true);
      }
    }
    void readRoster();
    return () => controller.abort();
  }, [prefix, detail.revision, canSelect, request]);
  const [date, setDate] = useState<string | null>(null),
    [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    day?: MoveDay;
    error?: string;
  } | null>(null);
  const [chosen, setChosen] = useState<number | null>(null),
    [reviewing, setReviewing] = useState(false);
  const key = [
    tenant,
    booking,
    detail.revision,
    destination,
    date,
    generation,
  ].join("/");
  useEffect(() => {
    if (date !== null && !validMoveDate(date)) return;
    const controller = new AbortController();
    const q = new URLSearchParams({ revision: String(detail.revision) });
    if (destination) q.set("practitioner", destination);
    if (date) q.set("day", date);
    async function read() {
      try {
        const r = await request(
          "/api/workspace/tenants/" +
            tenant +
            "/appointments/" +
            booking +
            "/move-day?" +
            q,
          { signal: controller.signal },
        );
        const value = await r.json<{ error?: string }>();
        if (controller.signal.aborted) return;
        if (!r.ok) {
          const msg =
            value.error && Object.hasOwn(moveFailures, value.error)
              ? moveFailures[value.error]
              : r.status === 403 || r.status === 401
                ? "Access restricted."
                : r.status === 409
                  ? "The appointment changed. Refresh its detail."
                  : "Availability is unavailable.";
          setResult({ key, error: msg });
          return;
        }
        const day = projectMoveDay(value, detail.revision, date);
        if (destination && day.practitioner !== destination)
          throw Error("Unexpected practitioner");
        setResult({ key, day });
      } catch {
        if (!controller.signal.aborted)
          setResult({ key, error: "Availability is unavailable." });
      }
    }
    void read();
    return () => controller.abort();
  }, [
    tenant,
    booking,
    detail.revision,
    destination,
    date,
    generation,
    request,
    key,
  ]);
  const current = result?.key === key ? result : null,
    day = current?.day;
  const proposed = day?.proposed;
  const labelCounts = new Map<string, number>([[detail.practitioner, 1]]);
  for (const practitioner of roster?.practitioners ?? []) {
    labelCounts.set(
      practitioner.label,
      (labelCounts.get(practitioner.label) ?? 0) + 1,
    );
  }
  const review = !!(
    reviewing &&
    day?.review &&
    proposed &&
    chosen !== null &&
    day.starts.includes(chosen)
  );
  return (
    <fieldset
      className="cancellation-review"
      onFocus={(e) => e.target.scrollIntoView({ block: "nearest" })}
    >
      <legend>
        {review ? "Review appointment move" : "Reschedule appointment"}
      </legend>
      <p>
        Booking {detail.reference} · Revision {detail.revision} · Confirmation{" "}
        {confirmations[detail.confirmation]}
      </p>
      <p>
        {detail.service} · {detail.practitioner} · {detail.location}
      </p>
      <p>
        Current appointment: {when(detail.start, detail.timezone)} (
        {detail.timezone})
      </p>
      {review && day && proposed && chosen !== null ? (
        <>
          <p>
            <strong>Proposed appointment</strong>{" "}
            {when(chosen, day.business_timezone)} ({day.business_timezone})
          </p>
          <p>
            {proposed.service_name} ·{" "}
            {destination && <strong>Proposed practitioner: </strong>}
            {proposed.staff_name}
            {destination &&
              (labelCounts.get(proposed.staff_name) ?? 0) > 1 &&
              " (" + destination + ")"}{" "}
            · {proposed.location_name}
          </p>
          {proposed.practitioner_timezone === day.business_timezone &&
          proposed.location_timezone === day.business_timezone ? (
            <p>
              Business, practitioner and location use {day.business_timezone}.
            </p>
          ) : (
            <p>
              Practitioner: {when(chosen, proposed.practitioner_timezone)} (
              {proposed.practitioner_timezone})<br />
              Location: {when(chosen, proposed.location_timezone)} (
              {proposed.location_timezone})
            </p>
          )}
          <p>
            {proposed.duration_minutes} minutes · Preparation{" "}
            {proposed.buffer_before_minutes} min · Recovery{" "}
            {proposed.buffer_after_minutes} min
          </p>
          {(
            [
              "grid_minutes",
              "notice_minutes",
              "horizon_days",
              "practitioner_timezone",
              "location_timezone",
            ] as const
          ).map(
            (field, i) =>
              day.original[field] !== proposed[field] && (
                <p key={field}>
                  {
                    [
                      "Start grid (minutes)",
                      "Minimum notice (minutes)",
                      "Booking horizon (days)",
                      "Practitioner timezone",
                      "Location timezone",
                    ][i]
                  }
                  : {day.original[field]} → {proposed[field]}
                </p>
              ),
          )}
          <p>
            The original appointment stays reserved until this move succeeds.
            The proposed time can still be booked by someone else.
          </p>
          <button type="button" onClick={() => setReviewing(false)}>
            Change time
          </button>
          <button
            type="button"
            onClick={() =>
              commit({
                service: day.service,
                practitioner: day.practitioner,
                location: day.location,
                start_ms: chosen,
                review: day.review!,
              })
            }
          >
            Confirm reschedule
          </button>
        </>
      ) : (
        <>
          {canSelect && roster && (
            <>
              <label htmlFor="move-practitioner">Practitioner</label>
              <select
                id="move-practitioner"
                value={destination ?? roster.current}
                onChange={(e) => {
                  setDestination(
                    e.target.value === roster.current ? null : e.target.value,
                  );
                  setDate(null);
                  setChosen(null);
                  setReviewing(false);
                }}
              >
                <option value={roster.current}>
                  {detail.practitioner} (current)
                </option>
                {roster.practitioners.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                    {(labelCounts.get(p.label) ?? 0) > 1 ? " · " + p.id : ""}
                  </option>
                ))}
              </select>
            </>
          )}
          {canSelect && rosterError && (
            <p role="status">Practitioner choices are unavailable.</p>
          )}
          <label>
            Practitioner-local date {day && "(" + day.timezone + ")"}{" "}
            <input
              type="date"
              min="1900-01-01"
              max="2100-12-31"
              value={date ?? day?.date ?? ""}
              onChange={(e) => {
                setChosen(null);
                setDate(e.target.value);
              }}
            />
          </label>
          {!current && (
            <p role="status">
              {date === "" ? "Choose a date." : "Loading available times…"}
            </p>
          )}
          {current?.error && <p role="status">{current.error}</p>}
          {day && !day.starts.length && (
            <p role="status">
              No alternative times are available on this date.
            </p>
          )}
          {day && !!day.starts.length && (
            <>
              <label htmlFor="move-time">Available time</label>
              <select
                id="move-time"
                value={chosen ?? ""}
                onChange={(e) =>
                  setChosen(e.target.value ? Number(e.target.value) : null)
                }
              >
                <option value="">Select a time</option>
                {day.starts.map((ms) => (
                  <option key={ms} value={ms}>
                    {when(ms, day.timezone)}
                    {ms === detail.start ? " (current appointment time)" : ""}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={chosen === null}
                onClick={() => setReviewing(true)}
              >
                Review move
              </button>
            </>
          )}
          {current && (
            <button
              type="button"
              onClick={() => {
                setChosen(null);
                setGeneration((g) => g + 1);
              }}
            >
              Refresh times
            </button>
          )}
        </>
      )}
      <button type="button" onClick={dismiss}>
        Return to appointment
      </button>
    </fieldset>
  );
}
