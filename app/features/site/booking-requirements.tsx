import { useState, type FormEvent } from "react";
import {
  channels,
  itemKey,
  type AssistedCapture,
  type BookingForm,
  type CaptureChannel,
  type ResponseValue,
} from "../../lib/assisted-booking";

export const channelLabel = {
  telephone: "Telephone assistance",
  in_person: "In-person assistance",
};
const purpose: Record<string, string> = {
  booking_terms: "Booking terms",
  cancellation: "Cancellation policy",
  privacy_notice: "Privacy notice",
  service_acknowledgement: "Service acknowledgement",
  required_consent: "Required consent",
};

export function BookingRequirements({
  form,
  initial,
  busy,
  submit,
  label,
}: {
  form: BookingForm;
  initial: AssistedCapture | null;
  busy: boolean;
  submit: (capture: AssistedCapture) => void;
  label: string;
}) {
  const [channel, setChannel] = useState<CaptureChannel | "">(
    initial?.channel ?? "",
  );
  const [error, setError] = useState("");
  const permitted = channels.filter((c) =>
    form.items.every((i) => !i.required || i.channels.includes(c)),
  );
  const visible = form.items.filter(
    (i) => channel && i.channels.includes(channel),
  );
  const prior = new Map(initial?.responses.map((r) => [r.key, r.value]));
  function collect(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!channel || !permitted.includes(channel)) return;
    const data = new FormData(event.currentTarget);
    const responses: AssistedCapture["responses"] = [];
    for (const i of visible) {
      const key = itemKey(i),
        raw = data
          .getAll(key)
          .map(String)
          .map((s) => s.trim())
          .filter(Boolean);
      if (!raw.length) {
        if (i.required) {
          setError("Enter a response for " + i.wording);
          return;
        }
        continue;
      }
      let value: ResponseValue = raw[0];
      if (i.kind === "multiple_choice") value = raw;
      else if (i.kind === "number") value = Number(value);
      else if (
        i.family === "policy" ||
        i.kind === "acknowledgement" ||
        i.kind === "yes_no"
      )
        value = value === "true";
      if (
        i.required &&
        (i.family === "policy" || i.kind === "acknowledgement") &&
        value !== true
      ) {
        setError(
          "This booking requires an affirmative response to " + i.wording,
        );
        return;
      }
      responses.push({ key, value });
    }
    const destination = String(data.get("destination") ?? "").trim();
    submit({
      version: form.version,
      channel,
      destination:
        form.contact === "email" ? destination.toLowerCase() : destination,
      responses,
    });
  }
  return (
    <form onSubmit={collect}>
      <h2>Booking requirements</h2>
      <p>
        Read the wording to the selected customer and record their own
        responses.
      </p>
      {error && <p role="alert">{error}</p>}
      {!permitted.length ? (
        <p role="alert">
          These requirements cannot be completed through a single approved
          assisted channel.
        </p>
      ) : (
        <>
          <label>
            Capture channel
            <select
              required
              value={channel}
              onChange={(e) => {
                setChannel(e.target.value as CaptureChannel);
                setError("");
              }}
            >
              <option value="">Select a channel</option>
              {permitted.map((c) => (
                <option value={c} key={c}>
                  {channelLabel[c]}
                </option>
              ))}
            </select>
          </label>
          {channel && (
            <fieldset key={channel} disabled={busy}>
              <legend>Customer responses</legend>
              <label>
                Booking{" "}
                {form.contact === "email"
                  ? "email address"
                  : "telephone number"}
                <input
                  name="destination"
                  required
                  type={form.contact === "email" ? "email" : "tel"}
                  pattern={
                    form.contact === "telephone"
                      ? "[+][1-9][0-9]{6,14}"
                      : undefined
                  }
                  maxLength={254}
                  defaultValue={initial?.destination ?? ""}
                />
              </label>
              {visible.map((i) => {
                const k = itemKey(i),
                  v = initial?.channel === channel ? prior.get(k) : undefined;
                return (
                  <div key={k}>
                    <label>
                      {purpose[i.kind] && <span>{purpose[i.kind]} · </span>}
                      {i.wording} ({i.required ? "required" : "optional"})
                      {i.family === "policy" ||
                      i.kind === "yes_no" ||
                      i.kind === "acknowledgement" ? (
                        <select
                          name={k}
                          required={i.required}
                          defaultValue={v === undefined ? "" : String(v)}
                        >
                          <option value="">No response recorded</option>
                          <option value="true">Yes</option>
                          <option value="false">No</option>
                        </select>
                      ) : i.kind === "single_choice" ||
                        i.kind === "multiple_choice" ? (
                        <select
                          name={k}
                          required={i.required}
                          multiple={i.kind === "multiple_choice"}
                          defaultValue={
                            i.kind === "multiple_choice"
                              ? Array.isArray(v)
                                ? v
                                : []
                              : String(v ?? "")
                          }
                        >
                          {i.kind === "single_choice" && (
                            <option value="">Choose an option</option>
                          )}
                          {i.rules.options?.map((o) => (
                            <option key={o.id} value={o.id}>
                              {o.label}
                            </option>
                          ))}
                        </select>
                      ) : i.kind === "long_text" ? (
                        <textarea
                          name={k}
                          required={i.required}
                          maxLength={i.rules.maxLength ?? 1200}
                          defaultValue={String(v ?? "")}
                        />
                      ) : (
                        <input
                          name={k}
                          type={
                            i.kind === "number"
                              ? "number"
                              : i.kind === "date"
                                ? "date"
                                : "text"
                          }
                          step={i.kind === "number" ? "any" : undefined}
                          min={i.rules.min}
                          max={i.rules.max}
                          maxLength={i.rules.maxLength ?? 160}
                          required={i.required}
                          defaultValue={String(v ?? "")}
                        />
                      )}
                    </label>
                  </div>
                );
              })}
              <button disabled={busy}>{label}</button>
            </fieldset>
          )}
        </>
      )}
    </form>
  );
}

export function CaptureSummary({
  form,
  capture,
}: {
  form: BookingForm;
  capture: AssistedCapture;
}) {
  const answers = new Map(capture.responses.map((r) => [r.key, r.value]));
  return (
    <dl>
      <dt>Capture channel</dt>
      <dd>{channelLabel[capture.channel]}</dd>
      <dt>Booking contact destination</dt>
      <dd>{capture.destination}</dd>
      {form.items
        .filter((i) => i.channels.includes(capture.channel))
        .map((i) => {
          const value = answers.get(itemKey(i));
          const label = (v: string) =>
            i.rules.options?.find((o) => o.id === v)?.label ?? v;
          const display =
            value === undefined
              ? "No response"
              : typeof value === "boolean"
                ? value
                  ? "Yes"
                  : "No"
                : Array.isArray(value)
                  ? value.map(label).join(", ")
                  : label(String(value));
          return (
            <div key={itemKey(i)}>
              <dt>
                {i.wording} · revision {i.revision}
              </dt>
              <dd>{display}</dd>
            </div>
          );
        })}
    </dl>
  );
}
