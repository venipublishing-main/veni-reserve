import pg from "pg";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, URLSearchParams } from "node:url";
import { performance } from "node:perf_hooks";
import { parseSelection } from "./contract.mjs";

export function dateString(s) {
  if (typeof s !== "string" || !/^20\d\d-\d\d-\d\d$|^2100-\d\d-\d\d$/.test(s))
    return false;
  const stamp = Date.parse(s + "T12:00:00Z");
  return (
    Number.isFinite(stamp) && new Date(stamp).toISOString().slice(0, 10) === s
  );
}
export function dayRequest(raw) {
  const url = new URL(raw, "http://127.0.0.1");
  const dates = url.searchParams.getAll("date"),
    times = url.searchParams.getAll("start");
  if (!dates.length && !times.length) return null;
  if (dates.length !== 1 || !dateString(dates[0]) || times.length > 1)
    throw Error("Invalid day");
  const start = times.length ? Number(times[0]) : null;
  if (
    times.length &&
    (!/^\d{12,13}$/.test(times[0]) ||
      !Number.isSafeInteger(start) ||
      start % 60000 !== 0)
  )
    throw Error("Invalid time");
  url.searchParams.delete("date");
  url.searchParams.delete("start");
  const q = parseSelection(raw.split("?")[0] + "?" + url.searchParams);
  if (!q || !q.version || !q.location || (!q.staff && !q.automatic))
    throw Error("Incomplete selection");
  return { q, date: dates[0], start };
}
export function selectionParams(q) {
  return new URLSearchParams({
    version: q.version,
    service: q.service,
    location: q.location,
    ...(q.staff ? { staff: q.staff } : { mode: "NO_PREFERENCE" }),
  });
}
export function localDate(stamp, zone) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(stamp);
}
export function dayConnection(stack) {
  if (
    !/^project_id = "reserve_m32_local"/m.test(
      readFileSync(join(stack, "supabase/config.toml"), "utf8"),
    )
  )
    throw Error("Local stack required");
  return {
    host: "127.0.0.1",
    port: 59422,
    database: "postgres",
    user: "reserve_sample_day_transport",
    password: readFileSync(join(stack, "day-reader-key"), "utf8").trim(),
  };
}
export function dayReader(stack) {
  const pool = new pg.Pool({
    ...dayConnection(stack),
    max: 2,
    connectionTimeoutMillis: 400,
    query_timeout: 2700,
    idleTimeoutMillis: 1000,
  });
  pool.on("error", () => {}); // The next read must establish a healthy connection.
  return {
    close: () => pool.end(),
    async form(q) {
      const result = await pool.query(
        "select reserve_sample.form_context($1,$2,$3,$4,$5,$6) as form",
        [q.slug, q.version, q.service, q.location, q.staff, q.automatic],
      );
      return result.rows[0]?.form;
    },
    async read({ q, date }) {
      const { rows } = await pool.query(
        "select reserve_sample.available_day($1,$2,$3,$4,$5,$6,$7) as day",
        [q.slug, q.version, q.service, q.location, q.staff, q.automatic, date],
      );
      const day = rows[0]?.day;
      if (
        !day ||
        Object.keys(day).sort().join() !==
          "date,generation,locale,selection,starts,timezone" ||
        day.generation !== q.version ||
        day.date !== date ||
        typeof day.locale !== "string" ||
        typeof day.timezone !== "string" ||
        !Array.isArray(day.starts) ||
        day.starts.length > 256
      )
        return null;
      const s = day.selection;
      if (
        !s ||
        s.mode !== (q.automatic ? "NO_PREFERENCE" : "NAMED") ||
        s.service !== q.service ||
        s.location !== q.location ||
        (s.staff ?? null) !== q.staff ||
        Object.keys(s).sort().join() !==
          (q.automatic
            ? "location,mode,service"
            : "location,mode,service,staff")
      )
        return null;
      const format = new Intl.DateTimeFormat("en-CA", {
        timeZone: day.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
      if (
        !day.starts.every(
          (n, i) =>
            Number.isSafeInteger(n) &&
            n % 60000 === 0 &&
            (!i || n > day.starts[i - 1]) &&
            format.format(n) === date,
        )
      )
        return null;
      return day;
    },
  };
}

// One loopback listener. Ignore forwarded identity. A global quota also bounds invented slug keys.
export function admission() {
  let inFlight = 0;
  const recent = [];
  return function enter(peer, slug) {
    const now = performance.now();
    while (recent.length && recent[0].at <= now - 10000) recent.shift();
    if (
      inFlight >= 2 ||
      recent.length >= 80 ||
      recent.filter((h) => h.peer === peer && h.slug === slug).length >= 40
    )
      return null;
    recent.push({ at: now, peer, slug });
    inFlight++;
    return () => {
      inFlight--;
    };
  };
}
