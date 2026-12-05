// Offline rehearsal of a manager-reviewed crosswalk. This produces a reconciliation
// worksheet, never an appointment, customer, notification or authoritative import.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import process from "node:process";
import console from "node:console";

export function reconcile(rows, mapping, previous = new Map()) {
  const entries = new Map(previous),
    dispositions = [];
  const ordered = [...rows].sort((a, b) => a.key.localeCompare(b.key));
  const seen = new Set();
  const counts = new Map();
  for (const row of rows) counts.set(row.key, (counts.get(row.key) ?? 0) + 1);
  for (const row of ordered) {
    const prior = entries.get(row.key);
    if (!row.key || counts.get(row.key) > 1) {
      dispositions.push("duplicate_source_key");
      continue;
    }
    seen.add(row.key);
    const person = mapping.people[row.person],
      service = mapping.services[row.service],
      staff = mapping.staff[row.staff],
      location = mapping.locations[row.location];
    if (!person || !service || !staff || !location) {
      dispositions.push("mapping_review");
      continue;
    }
    if (!["booked", "cancelled"].includes(row.status)) {
      dispositions.push("status_review");
      continue;
    }
    if (
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(row.start)
    ) {
      dispositions.push("timezone_review");
      continue;
    }
    const start = Date.parse(row.start),
      end = start + service.minutes * 60000;
    if (
      !Number.isFinite(start) ||
      !Number.isSafeInteger(service.minutes) ||
      service.minutes <= 0
    ) {
      dispositions.push("time_review");
      continue;
    }
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: location.zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    }).formatToParts(start);
    const t = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    if (
      row.start.slice(0, 19) !==
      t.year +
        "-" +
        t.month +
        "-" +
        t.day +
        "T" +
        t.hour +
        ":" +
        t.minute +
        ":" +
        t.second
    ) {
      dispositions.push("timezone_review");
      continue;
    }
    const normalized = {
      person,
      service: service.id,
      staff,
      location: location.id,
      start,
      end,
      from: start - service.before * 60000,
      until: end + service.after * 60000,
      status: row.status,
    };
    const digest = createHash("sha256")
      .update(JSON.stringify(normalized))
      .digest("hex");
    if (prior?.digest === digest) {
      dispositions.push("matched");
      continue;
    }
    if (
      normalized.status === "booked" &&
      [...entries].some(
        ([k, b]) =>
          k !== row.key &&
          b.status === "booked" &&
          b.staff === staff &&
          normalized.from < b.until &&
          b.from < normalized.until,
      )
    ) {
      dispositions.push("capacity_review");
      continue;
    }
    entries.set(row.key, { ...normalized, digest });
    dispositions.push(prior ? "delta_review" : "staged");
  }
  for (const key of previous.keys())
    if (!seen.has(key)) dispositions.push("missing_from_export_review");
  return { entries, dispositions };
}
export function syntheticTransition() {
  const mapping = {
    people: { family1: "person-A", family2: "person-B" },
    services: { exam: { id: "exam", minutes: 35, before: 5, after: 10 } },
    staff: { alpha: "practitioner-A" },
    locations: { main: { id: "main", zone: "Africa/Johannesburg" } },
  };
  const base = {
    key: "visit-A",
    person: "family1",
    service: "exam",
    staff: "alpha",
    location: "main",
    status: "booked",
    start: "2027-01-04T09:00:00+02:00",
  };
  const family = {
    ...base,
    key: "visit-B",
    person: "family2",
    start: "2027-01-04T09:50:00+02:00",
  };
  const first = reconcile([base, family], mapping);
  assert.deepEqual(first.dispositions, ["staged", "staged"]);
  assert.deepEqual(
    reconcile([family, base], mapping, first.entries).dispositions,
    ["matched", "matched"],
  );
  const delta = reconcile(
    [
      { ...base, status: "cancelled" },
      family,
      { ...family, key: "visit-C", start: "2027-01-04T10:30:00+02:00" },
    ],
    mapping,
    first.entries,
  );
  assert.deepEqual(delta.dispositions, [
    "delta_review",
    "matched",
    "capacity_review",
  ]);
  assert.equal(
    reconcile([family], mapping, first.entries).dispositions.at(-1),
    "missing_from_export_review",
  );
  assert.deepEqual(
    reconcile([{ ...base, start: "2027-01-04T09:00:00+01:00" }], mapping)
      .dispositions,
    ["timezone_review"],
  );
  assert.deepEqual(
    reconcile([{ ...base, person: "unmapped" }], mapping).dispositions,
    ["mapping_review"],
  );
  assert.deepEqual(reconcile([family, family], mapping).dispositions, [
    "duplicate_source_key",
    "duplicate_source_key",
  ]);
  assert.equal(first.entries.size, 2);
  return {
    initial: first.dispositions,
    finalDelta: delta.dispositions,
    replayed: 2,
    operationalWrites: 0,
    notifications: 0,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  console.log(JSON.stringify(syntheticTransition()));
