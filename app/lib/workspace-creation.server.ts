import { assistedProof, bookingForm } from "./assisted-booking";
import { customerRegistration } from "./customer-registration.server";
import {
  creationDecision,
  creationReceipt,
  creationErrors,
  isId,
  isStart,
} from "./appointment-creation";
import { record } from "./practitioner-schedule.server";
import { validMoveDate } from "./appointment-move";
import { submitOperatorBooking } from "./operator-booking.server";
import { privateHeaders } from "./product-access.server";

export async function workspaceCreation(
  request: Request,
  target: string,
  op: string,
  call: (name: string, args: object) => Promise<Response>,
) {
  const json = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: privateHeaders });
  if (request.method !== "POST")
    return json({ error: "method_unavailable" }, 405);
  if (!request.headers.get("Content-Type")?.startsWith("application/json"))
    return json({ error: "invalid_input" }, 400);
  const raw = await request.text();
  if (raw.length > (["review", "commit"].includes(op) ? 32768 : 2048))
    return json({ error: "invalid_input" }, 400);
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "invalid_input" }, 400);
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    return json({ error: "invalid_input" }, 400);
  if (["register-review", "register-receipt", "register"].includes(op))
    return customerRegistration(target, op, body, call);
  const fields = (...keys: string[]) =>
    Object.keys(body).length === keys.length &&
    keys.every((k) => Object.hasOwn(body, k));
  const ids = (...keys: string[]) => keys.every((k) => isId(body[k]));
  const nullable = (k: string) => body[k] === null || isId(body[k]);
  const fail = (message: unknown, status: number) => {
    if (status === 401 || status === 403 || message === "unauthorized")
      return json({ error: "access_denied" }, 403);
    if (
      status === 409 &&
      typeof message === "string" &&
      Object.hasOwn(creationErrors, message)
    )
      return json({ error: message }, 409);
    if (status === 400) return json({ error: "invalid_input" }, 400);
    return json({ error: "outcome_unverified" }, 503);
  };
  if (op === "commit" || op === "receipt" || op === "close-expired") {
    const { capture, ...decision } = body;
    const d = creationDecision(decision);
    if (
      !d ||
      (capture !== undefined &&
        (op === "receipt" || !assistedProof.test(d.review))) ||
      (op === "commit" && assistedProof.test(d.review) && !record(capture))
    )
      return json({ error: "invalid_input" }, 400);
    if (
      op === "close-expired" &&
      (!assistedProof.test(d.review) || capture !== undefined)
    )
      return json({ error: "invalid_input" }, 400);
    const invoke = () =>
      call(
        assistedProof.test(d.review)
          ? "commit_assisted_creation"
          : "commit_creation",
        {
          target,
          ...d,
          receipt_only: op === "receipt",
          ...(assistedProof.test(d.review) ? { capture: capture ?? null } : {}),
        },
      );
    if (op === "close-expired") {
      const r = await invoke(),
        v = await r.json<{ expired?: boolean; message?: string }>();
      if (!r.ok) return fail(v.message, r.status);
      if (v.expired === true) return json({ expired: true });
      const receipt = creationReceipt(v, d);
      return receipt ? json(receipt) : fail(null, 503);
    }
    if (op === "receipt") {
      const r = await invoke(),
        v = await r.json<{ message?: string; recorded?: boolean }>();
      if (!r.ok) return fail(v.message, r.status);
      if (v.recorded === false) return json({ recorded: false });
      const receipt = creationReceipt(v, d);
      return receipt ? json(receipt) : fail(null, 503);
    }
    const result = await submitOperatorBooking(
      async () => {
        const r = await invoke();
        if (r.ok && !creationReceipt(await r.clone().json(), d))
          throw Error("Invalid receipt");
        return r;
      },
      { ...d, target, selection: "NAMED" },
    );
    return result.ok
      ? json(result.receipt)
      : fail(
          result.reason,
          Object.hasOwn(creationErrors, result.reason) ? 409 : 503,
        );
  }
  if (
    op === "requirements" &&
    fields("customer", "service", "location") &&
    ids("customer", "service", "location")
  ) {
    const r = await call("creation_requirements", { target, ...body }),
      v = await r.json<unknown>();
    if (!r.ok) return fail(record(v) ? v.message : null, r.status);
    const form = bookingForm(v);
    return form ? json(form) : fail(null, 503);
  }
  const valid =
    op === "customers"
      ? fields("search", "after_id") &&
        typeof body.search === "string" &&
        body.search.trim().length >= 2 &&
        body.search.length <= 160 &&
        nullable("after_id")
      : op === "choices"
        ? fields("service", "location", "after_id") &&
          nullable("service") &&
          nullable("location") &&
          nullable("after_id")
        : op === "day"
          ? fields(
              "customer",
              "service",
              "location",
              "practitioner",
              "on_date",
            ) &&
            ids("customer", "service", "location", "practitioner") &&
            typeof body.on_date === "string" &&
            validMoveDate(body.on_date)
          : op === "review" &&
            fields(
              "customer",
              "service",
              "location",
              "practitioner",
              "start_ms",
              ...(record(body.capture) ? ["capture"] : []),
            ) &&
            ids("customer", "service", "location", "practitioner") &&
            isStart(body.start_ms);
  if (!valid) return json({ error: "invalid_input" }, 400);
  const response = await call(
      op === "review" && body.capture ? "review_booking" : "creation_" + op,
      { target, ...body },
    ),
    v = await response.json<unknown>();
  if (!response.ok) return fail(record(v) ? v.message : null, response.status);
  if (op === "choices" || op === "customers") {
    if (!Array.isArray(v) || v.length > (op === "customers" ? 10 : 30))
      return fail(null, 503);
    const rows = [];
    for (const row of v) {
      if (!record(row) || !isId(row.id) || typeof row.label !== "string")
        return fail(null, 503);
      const suffix = row.phone_suffix;
      if (
        op === "customers" &&
        !(
          suffix === null ||
          (typeof suffix === "string" && /^\d{4}$/.test(suffix))
        )
      )
        return fail(null, 503);
      rows.push({
        id: row.id,
        label: row.label,
        ...(op === "customers" ? { phone_suffix: suffix } : {}),
      });
    }
    return json(rows);
  }
  if (!record(v)) return fail(null, 503);
  if (op === "day") {
    if (
      !Array.isArray(v.starts) ||
      !v.starts.every(isStart) ||
      typeof v.timezone !== "string" ||
      v.date !== body.on_date
    )
      return fail(null, 503);
    const form = v.form === undefined ? undefined : bookingForm(v.form);
    if (form === null) return fail(null, 503);
    return json({
      starts: v.starts,
      date: v.date,
      timezone: v.timezone,
      ...(form ? { form } : {}),
    });
  }
  const allowed = [
    "service_name",
    "location_name",
    "staff_name",
    "customer_name",
    "business_timezone",
    "practitioner_timezone",
    "location_timezone",
  ];
  const minutes = [
    "duration_minutes",
    "buffer_before_minutes",
    "buffer_after_minutes",
    "notice_minutes",
    "horizon_days",
    "grid_minutes",
  ];
  if (
    v.start_ms !== body.start_ms ||
    !allowed.every((k) => typeof v[k] === "string") ||
    !minutes.every((k) => Number.isSafeInteger(v[k]) && Number(v[k]) >= 0) ||
    typeof v.review !== "string" ||
    (body.capture
      ? !assistedProof.test(v.review)
      : !/^[0-9]{1,12}\.[0-9a-f]{64}$/.test(v.review))
  )
    return fail(null, 503);
  return json(
    Object.fromEntries(
      [...allowed, ...minutes, "start_ms", "review"].map((k) => [k, v[k]]),
    ),
  );
}
