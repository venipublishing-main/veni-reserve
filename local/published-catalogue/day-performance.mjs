import pg from "pg";
import { dirname } from "node:path";
import { dayConnection } from "./day-reader.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { URLSearchParams } from "node:url";
import { cpus, platform } from "node:os";
import {
  catalogueRecord,
  createPractitioner,
  fixtureClock,
  rpc,
  sql,
} from "../practitioner-schedules/fixture.mjs";
import {
  committed,
  fixedCommitClock,
} from "../practitioner-schedules/engine-fixture.mjs";
import { submitOperatorBooking } from "../../app/lib/operator-booking.server.ts";
import { approve, keyFile, slug } from "./fixture.mjs";
import { listen } from "./server.mjs";

export async function measureDays(f) {
  const day = "2026-11-09",
    people = [f.mara, f.hidden],
    samples = 7;
  console.log(
    "advisory environment",
    platform(),
    cpus()[0].model,
    sql("show server_version"),
  );
  const week = Array.from({ length: 7 }, (_, i) =>
    i === 0
      ? []
      : [
          { opens: 540, closes: 720 },
          { opens: 782, closes: 990 },
        ],
  );
  const publish = () => {
    f.version = approve(f.target);
  };
  async function add() {
    const id = await createPractitioner(
      f.token,
      f.target,
      "Synthetic load tutor " + people.length,
    );
    const edge = {
      enabled: true,
      online_bookable_override: null,
      duration_override_minutes: null,
      buffer_before_override_minutes: null,
      buffer_after_override_minutes: null,
      price_override_minor_units: null,
      staff_id: id,
    };
    for (const pair of [
      { kind: "STAFF_SERVICE", service_id: f.wheel, location_id: null },
      { kind: "STAFF_LOCATION", location_id: f.river, service_id: null },
    ]) {
      await catalogueRecord(f.token, f.target, "eligibility", "link", {
        ...edge,
        ...pair,
      }).save();
    }
    await f.write("save_practitioner_schedule", {
      practitioner: id,
      expected: 0,
      week,
    });
    sql(
      "insert into reserve_internal.operator_booking_policies values('" +
        f.target +
        "','" +
        id +
        "',15,false)",
    );
    people.push(id);
  }
  async function measure(label, automatic, size, status = 200) {
    // Independent listener per workload keeps measured latency independent of the previous workload's quota usage.
    const timings = [];
    const server = await listen(
      readFileSync(keyFile, "utf8"),
      0,
      dirname(keyFile),
      (t) => timings.push(t),
    );
    try {
      const params = new URLSearchParams({
        version: f.version,
        service: f.wheel,
        location: f.river,
        date: day,
        ...(automatic ? { mode: "NO_PREFERENCE" } : { staff: f.mara }),
      });
      const url =
        "http://127.0.0.1:" +
        server.address().port +
        "/catalogue/" +
        slug +
        "?" +
        params;
      const durations = [];
      let bytes,
        slots,
        failures = 0;
      for (let i = 0; i < samples + 2; i++) {
        const start = performance.now(),
          res = await globalThis.fetch(url, {
            headers: { Accept: "application/json" },
          }),
          body = await res.text();
        const elapsed = performance.now() - start;
        if (res.status !== 200) failures++;
        assert.equal(res.status, status, label);
        if (i >= 2) durations.push(elapsed);
        bytes = Buffer.byteLength(body);
        slots = JSON.parse(body).starts?.length;
      }
      // Separate restricted-role server measurement excludes HTTP and connection-pool overhead.
      const client = new pg.Client(dayConnection(dirname(keyFile)));
      let databaseMs;
      await client.connect();
      try {
        const plan = await client.query(
          "explain(analyze,format json) select reserve_sample.available_day($1,$2,$3,$4,$5,$6,$7)",
          [
            slug,
            f.version,
            f.wheel,
            f.river,
            automatic ? null : f.mara,
            automatic,
            day,
          ],
        );
        databaseMs = plan.rows[0]["QUERY PLAN"][0]["Execution Time"];
      } finally {
        await client.end();
      }
      durations.sort((a, b) => a - b);
      const app = timings
        .slice(2)
        .map((t) => t.applicationMs)
        .sort((a, b) => a - b);
      assert.equal(app.length, samples);
      console.log(
        "advisory measurement",
        JSON.stringify({
          label,
          size,
          samples,
          warmups: 2,
          median_ms: +durations[3].toFixed(1),
          p95_ms: +durations[6].toFixed(1),
          application_median_ms: +app[3].toFixed(3),
          database_probe_ms: databaseMs,
          bytes,
          slots,
          queries_per_request: 2,
          failures_including_warmups: failures,
        }),
      );
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
  fixtureClock("2026-11-01T00:00Z");
  try {
    await fixedCommitClock(async () => {
      for (const size of [1, 2, 5, 10, 20]) {
        if (size <= 2)
          sql(
            "update reserve_internal.staff_members set no_preference_eligible=" +
              (size === 2) +
              " where id='" +
              f.hidden +
              "'",
          );
        while (people.length < size) await add();
        publish();
        await measure("named", false, size);
        await measure("no preference", true, size);
      }
      sql(
        "update reserve_internal.locations set timezone_override='America/New_York' where id='" +
          f.river +
          "'",
      );
      publish();
      await measure("cross-zone", true, 20);
      for (const [hour, minute] of [
        [7, 0],
        [8, 0],
        [9, 0],
        [11, 2],
        [12, 2],
      ]) {
        committed(
          await submitOperatorBooking(
            (args) => rpc(f.token, "create_operator_appointment", args),
            {
              target: f.target,
              service: f.wheel,
              location: f.river,
              customer: f.customer,
              start_ms: Date.UTC(2026, 10, 9, hour, minute),
              selection: "NAMED",
              practitioner: f.mara,
              request_key: randomUUID(),
            },
          ),
        );
      }
      await measure("dense canonical occupancy", false, 20);
      sql(
        "update reserve_internal.operator_booking_policies set external_busy_required=true where staff_id='" +
          f.mara +
          "'",
      );
      await measure("required external source", false, 20, 503);
      await add();
      publish();
      await measure("complete roster over cap", true, 21, 503);
    });
  } finally {
    sql(
      "update reserve_internal.operator_booking_policies set external_busy_required=false where staff_id='" +
        f.mara +
        "';update reserve_internal.locations set timezone_override=null where id='" +
        f.river +
        "'",
    );
    if (people.length > 2)
      sql(
        "update reserve_internal.staff_members set no_preference_eligible=false where id=any(array[" +
          people
            .slice(2)
            .map((id) => "'" + id + "'::uuid")
            .join(",") +
          "])",
      );
    publish();
    fixtureClock();
  }
}
