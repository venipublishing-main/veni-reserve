import { useEffect, useState } from "react";
import type { Detail } from "../../lib/appointment-detail";
import { confirmations } from "../../lib/today-agenda";
import {
  projectMoveDay,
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
  tenant,
  booking,
  detail,
  commit,
  dismiss,
}: {
  tenant: string;
  booking: string;
  detail: Detail;
  commit: (move: Move) => void;
  dismiss: () => void;
}) {
  const request = useWorkspaceRequest();
  const [date, setDate] = useState<string | null>(null),
    [generation, setGeneration] = useState(0);
  const [result, setResult] = useState<{
    key: string;
    day?: MoveDay;
    error?: string;
  } | null>(null);
  const [chosen, setChosen] = useState<number | null>(null),
    [reviewing, setReviewing] = useState(false);
  const key = [tenant, booking, detail.revision, date, generation].join("/");
  useEffect(() => {
    if (date !== null && !validMoveDate(date)) return;
    const controller = new AbortController();
    const q = new URLSearchParams({ revision: String(detail.revision) });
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
        setResult({ key, day: projectMoveDay(value, detail.revision, date) });
      } catch {
        if (!controller.signal.aborted)
          setResult({ key, error: "Availability is unavailable." });
      }
    }
    void read();
    return () => controller.abort();
  }, [tenant, booking, detail.revision, date, generation, request, key]);
  const current = result?.key === key ? result : null,
    day = current?.day;
  const proposed = day?.proposed;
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
            {proposed.service_name} · {proposed.staff_name} ·{" "}
            {proposed.location_name}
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
                <select id="move-time"
                  value={chosen ?? ""}
                  onChange={(e) =>
                    setChosen(e.target.value ? Number(e.target.value) : null)
                  }
                >
                  <option value="">Select a time</option>
                  {day.starts.map((ms) => (
                    <option key={ms} value={ms}>
                      {when(ms, day.timezone)}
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
