import assert from "node:assert/strict";
import pg from "pg";
import { join, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { URLSearchParams } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import {
  request,
  rpc,
  sql,
  fixtureClock,
} from "../practitioner-schedules/fixture.mjs";
import {
  committed,
  fixedCommitClock,
  records,
} from "../practitioner-schedules/engine-fixture.mjs";
import { submitOperatorBooking } from "../../app/lib/operator-booking.server.ts";
import { changeOperatorAppointment } from "../../app/lib/operator-appointment.server.ts";
import { readNoPreferenceDay } from "../../app/lib/no-preference.server.ts";
import { canonicalAppointmentOccupancy } from "../../app/lib/appointment-occupancy.server.ts";
import { unconnectedConstraints } from "../../app/lib/location-constraints.server.ts";
import {
  configureHours,
  approve,
  decision,
  keyFile,
  slug,
} from "./fixture.mjs";
import { listen } from "./server.mjs";

export async function availabilityAcceptance(base, foreign) {
  const f = await configureHours(base);
  let root;
  const date = "2026-11-02"; // Monday in Johannesburg
  const minute = 60000,
    at = (h, m = 0) => Date.UTC(2026, 10, 2, h - 2, m);
  const q = () => ({
    version: f.version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    date,
  });
  const delegated = () => ({ ...q(), staff: undefined, mode: "NO_PREFERENCE" });
  const url = (params) =>
    root +
    "?" +
    new URLSearchParams(
      Object.entries(params).filter(([, v]) => v !== undefined),
    );
  async function get(params = q(), status = 200) {
    const res = await globalThis.fetch(url(params), {
      headers: { Accept: "application/json" },
    });
    assert.equal(res.status, status, JSON.stringify(params));
    assert.match(res.headers.get("cache-control"), /no-store/);
    const body = await res.json();
    if (status !== 200) assert.deepEqual(body, { error: "unavailable" });
    return body;
  }
  const starts = async (p) => (await get(p)).starts;
  const publish = () => {
    f.version = approve(f.target);
  };
  const appointments = async (start) =>
    committed(
      await submitOperatorBooking(
        (args) => rpc(f.token, "create_operator_appointment", args),
        {
          target: f.target,
          location: f.river,
          service: f.wheel,
          customer: f.customer,
          start_ms: start,
          selection: "NAMED",
          practitioner: f.mara,
          request_key: randomUUID(),
        },
      ),
    ).appointment_id;
  const mutate = async (operation, id, expected, fields) =>
    committed(
      await changeOperatorAppointment(
        (name, args) => rpc(f.token, name, args),
        {
          operation,
          args: {
            target: f.target,
            booking: id,
            expected,
            request_key: randomUUID(),
            ...fields,
          },
        },
      ),
    );
  let n = 0;
  async function check(label, fn) {
    const server = await listen(readFileSync(keyFile, "utf8"));
    root = "http://127.0.0.1:" + server.address().port + "/catalogue/" + slug;
    try {
      await fn();
      n++;
      console.log("PASS advisory", label);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
  fixtureClock("2026-11-01T00:00Z");
  try {
    await fixedCommitClock(async () => {
      await check(
        "whole-date named and complete No Preference projection, 20/30-minute grids and hidden-only starts",
        async () => {
          const named = await starts(),
            any = await get(delegated());
          assert(
            named.includes(at(9)) &&
              named.includes(at(13, 2)) &&
              !named.includes(at(12)),
          );
          assert(any.starts.includes(at(12)) && !named.includes(at(12)));
          assert.deepEqual(Object.keys(any).sort(), [
            "date",
            "generation",
            "locale",
            "selection",
            "starts",
            "timezone",
          ]);
          assert.deepEqual(any.selection, {
            mode: "NO_PREFERENCE",
            service: f.wheel,
            location: f.river,
          });
          assert(!JSON.stringify(any).includes(f.hidden));
          const result = await readNoPreferenceDay(
            (args) => rpc(f.token, "read_no_preference_day", args),
            {
              target: f.target,
              service: f.wheel,
              location: f.river,
              on_date: date,
            },
            ({ staffId }) => ({ interval: staffId === f.mara ? 20 : 30 }),
            canonicalAppointmentOccupancy(
              (args) => rpc(f.token, "read_appointment_occupancy", args),
              60000,
            ),
            unconnectedConstraints,
          );
          assert.deepEqual(
            any.starts,
            result.list().map((s) => s.start),
          );
        },
      );
      await check(
        "read and time selection leave six Appointment relations untouched",
        async () => {
          const before = records(f.target);
          await get({ ...q(), start: at(9) });
          assert.deepEqual(records(f.target), before);
        },
      );
      await check(
        "real create, decline, move, stale recovery and cancel",
        async () => {
          const from = at(10),
            to = at(13, 2),
            id = await appointments(from);
          assert(!(await starts()).includes(from));
          assert((await starts(delegated())).includes(from));
          await mutate("confirmation_changed", id, 1, {
            new_confirmation: "DECLINED",
          });
          assert(!(await starts()).includes(from));
          await mutate("rescheduled", id, 2, {
            start_ms: to,
            practitioner: f.mara,
            selection: "NAMED",
            location: null,
            service: null,
          });
          const moved = await starts();
          assert(moved.includes(from) && !moved.includes(to));
          const stale = await globalThis.fetch(url({ ...q(), start: to }));
          const html = await stale.text();
          assert.match(html, /That time is no longer available/);
          assert.match(html, /Mara Ellis/);
          assert(!html.includes(id) && !html.includes(f.customer));
          await mutate("cancelled", id, 3, { reason: "CUSTOMER_REQUEST" });
          assert((await starts()).includes(to));
        },
      );
      await check(
        "effective buffers, exact adjacency and stored historical bounds",
        async () => {
          const set = (fields) => {
            sql(
              "update reserve_internal.eligibility_links set " +
                fields +
                " where tenant_id='" +
                f.target +
                "' and staff_id='" +
                f.mara +
                "' and service_id='" +
                f.wheel +
                "' and kind='STAFF_SERVICE'",
            );
            publish();
          };
          set(
            "duration_override_minutes=20,buffer_before_override_minutes=10,buffer_after_override_minutes=10",
          );
          assert(!(await starts()).includes(at(9)));
          const id = await appointments(at(10, 20));
          const current = await starts();
          assert(
            current.includes(at(9, 40)) &&
              current.includes(at(11)) &&
              !current.includes(at(10)),
          );
          set(
            "duration_override_minutes=10,buffer_before_override_minutes=0,buffer_after_override_minutes=0",
          );
          assert(!(await starts()).includes(at(10, 40)));
          assert((await starts()).includes(at(11)));
          await mutate("cancelled", id, 1, { reason: "CUSTOMER_REQUEST" });
          set(
            "duration_override_minutes=null,buffer_before_override_minutes=null,buffer_after_override_minutes=null",
          );
        },
      );
      await check(
        "previous-day historical occupancy and single-millisecond overlap",
        async () => {
          await f.write("save_extra_availability", {
            entry: randomUUID(),
            practitioner: f.mara,
            on_date: date,
            opens: 0,
            closes: 180,
            expected: 0,
            cancel: false,
          });
          // Historical imports can have sub-minute boundaries which the current whole-minute writer cannot create.
          const midnight = at(0);
          const columns =
            "tenant_id,staff_id,service_id,location_id,actor_user_id,service_name,staff_name,location_name,practitioner_timezone,location_timezone,price_minor_units,currency,notice_minutes,horizon_days,grid_minutes,booking_source,action_source";
          for (const [shift, allowed] of [
            [0, true],
            [1, false],
          ]) {
            const id = randomUUID();
            sql(`insert into reserve_internal.appointments(id,booking_ref,start_ms,duration_minutes,buffer_before_minutes,buffer_after_minutes,status,confirmation,revision,${columns})
          select '${id}','VR-${id.slice(0, 12).toUpperCase()}',${midnight - 30 * minute + shift},30,0,0,'SCHEDULED','PENDING',1,${columns} from reserve_internal.appointments where tenant_id='${f.target}' and staff_id='${f.mara}' limit 1`);
            assert.equal((await starts()).includes(midnight), allowed);
            sql(
              "update reserve_internal.appointments set revision=revision+1,status='CANCELLED' where id='" +
                id +
                "'",
            );
          }
        },
      );
      await check(
        "repeated Location clock labels retain distinct absolute instants",
        async () => {
          const zone = (v) => {
            sql(
              "update reserve_internal.locations set timezone_override=" +
                v +
                " where id='" +
                f.river +
                "'",
            );
            publish();
          };
          zone("'America/New_York'");
          await f.write("save_extra_availability", {
            entry: randomUUID(),
            practitioner: f.mara,
            on_date: "2026-11-01",
            opens: 420,
            closes: 600,
            expected: 0,
            cancel: false,
          });
          const slots = await starts({ ...q(), date: "2026-11-01" });
          const both = ["2026-11-01T05:00Z", "2026-11-01T06:00Z"].map(
            Date.parse,
          );
          assert(both.every((t) => slots.includes(t)));
          const html = await (
            await globalThis.fetch(url({ ...q(), date: "2026-11-01" }))
          ).text();
          assert.match(html, /GMT-4/);
          assert.match(html, /GMT-5/);
          zone("null");
        },
      );
      await check(
        "required staff source with healthy alternative and global required dependencies",
        async () => {
          const reset = (table, field, value, where) =>
            sql(
              "update reserve_internal.operator_booking_" +
                table +
                " set " +
                field +
                "=" +
                value +
                " where tenant_id='" +
                f.target +
                "' " +
                where,
            );
          reset(
            "policies",
            "external_busy_required",
            true,
            "and staff_id='" + f.mara + "'",
          );
          await get(q(), 503);
          assert((await starts(delegated())).includes(at(12)));
          reset(
            "policies",
            "external_busy_required",
            false,
            "and staff_id='" + f.mara + "'",
          );
          for (const [table, field] of [
            ["locations", "hours_required"],
            ["locations", "capacity_required"],
            ["services", "resources_required"],
          ]) {
            reset(table, field, true, "");
            await get(q(), 503);
            reset(table, field, false, "");
          }
          sql(
            "delete from reserve_internal.operator_booking_policies where staff_id='" +
              f.mara +
              "'",
          );
          await get(q(), 503);
          sql(
            "insert into reserve_internal.operator_booking_policies values('" +
              f.target +
              "','" +
              f.mara +
              "',20,false)",
          );
        },
      );
      await check(
        "dated location closure, absence and cancelled positive grant",
        async () => {
          for (const scope of [
            { practitioner: f.mara, location: null },
            { practitioner: null, location: f.river },
          ]) {
            const args = {
              ...scope,
              entry: randomUUID(),
              on_date: date,
              opens: null,
              closes: null,
            };
            await f.write("save_dated_exception", {
              ...args,
              expected: 0,
              cancel: false,
            });
            assert.deepEqual(await starts(), []);
            await f.write("save_dated_exception", {
              ...args,
              expected: 1,
              cancel: true,
            });
          }
          const args = {
            entry: randomUUID(),
            practitioner: f.mara,
            on_date: date,
            opens: 360,
            closes: 470,
          };
          await f.write("save_extra_availability", {
            ...args,
            expected: 0,
            cancel: false,
          });
          assert((await starts()).includes(at(6)));
          await f.write("save_extra_availability", {
            ...args,
            opens: null,
            closes: null,
            expected: 1,
            cancel: true,
          });
          assert(!(await starts()).includes(at(6)));
        },
      );
      await check(
        "foreign IDs, invalid parent, hidden identity and invalid calendar inputs",
        async () => {
          for (const patch of [
            { service: foreign.wheel },
            { location: foreign.river },
            { staff: foreign.mara },
            { staff: f.hidden },
            { location: f.remote },
            { version: randomUUID() },
            { date: "2026-02-30" },
            { date: "2026-11-02/2026-11-03" },
            { start: at(9) + 1 },
            { date: "2101-01-01" },
          ])
            await get({ ...q(), ...patch }, 404);
          for (const bad of ["Unknown%20Slug", "unknown-studio"]) {
            const res = await globalThis.fetch(
              url(q()).replace("/alder-clay", "/" + bad),
            );
            assert.equal(res.status, 404);
          }
          assert.equal(
            (await globalThis.fetch(url(q()) + "&unknown=" + "a".repeat(480)))
              .status,
            414,
          );
        },
      );
      await check(
        "withdrawal, inactive service, revoked, expired and failed Account decision",
        async () => {
          const old = q();
          sql(
            "update reserve_internal.services set status='INACTIVE' where id='" +
              f.wheel +
              "'",
          );
          await get(old, 404);
          publish();
          await get(q(), 404);
          sql(
            "update reserve_internal.services set status='ACTIVE' where id='" +
              f.wheel +
              "'",
          );
          publish();
          await get(old, 404);
          for (const patch of [
            { revoked_at: "2026-01-01Z" },
            { expires_at: "2020-01-02Z" },
          ]) {
            decision(f.target, patch);
            await get(q(), 404);
          }
          decision(f.target);
          sql(
            "revoke execute on function reserve_internal.account_publish_entitlement(uuid) from reserve_sample_catalogue_reader",
          );
          try {
            await get(q(), 404);
          } finally {
            sql(
              "grant execute on function reserve_internal.account_publish_entitlement(uuid) to reserve_sample_catalogue_reader",
            );
          }
        },
      );
      await check(
        "private read privileges and anonymous RPC boundary",
        async () => {
          for (const role of ["anon", "authenticated", "service_role"])
            assert.equal(
              sql(
                "select has_function_privilege('" +
                  role +
                  "','reserve_sample.available_day(text,uuid,uuid,uuid,uuid,boolean,date)','execute')",
              ),
              "f",
            );
          const permitted = sql(
            "select count(*) from pg_proc p where pronamespace in ('public'::regnamespace,'reserve_sample'::regnamespace,'reserve_internal'::regnamespace) and (proname like 'reserve_%' or pronamespace<>'public'::regnamespace) and has_schema_privilege('reserve_sample_day_transport',p.pronamespace,'usage') and has_function_privilege('reserve_sample_day_transport',p.oid,'execute') and (proname like '%operator%' or proname in ('roster','exceptions','read_service_day','read_no_preference_day','read_appointment_occupancy'))",
          );
          assert.equal(permitted, "0");
          assert.equal(
            sql(
              "select has_any_column_privilege('reserve_sample_day_transport','reserve_internal.appointments','select')",
            ),
            "f",
          );
          const login = {
            host: "127.0.0.1",
            port: 59422,
            database: "postgres",
            user: "reserve_sample_day_transport",
          };
          const wrong = new pg.Client({ ...login, password: randomUUID() });
          await assert.rejects(() => wrong.connect(), { code: "28P01" });
          await wrong.end();
          const client = new pg.Client({
            ...login,
            password: readFileSync(
              join(dirname(keyFile), "day-reader-key"),
              "utf8",
            ).trim(),
          });
          await client.connect();
          try {
            for (const query of [
              "select * from reserve_internal.appointments limit 0",
              "select reserve_internal.read_appointment_occupancy(null,null,0,1)",
              "select * from reserve_sample.roster(null,null,null)",
            ]) {
              await assert.rejects(() => client.query(query), {
                code: "42501",
              });
            }
          } finally {
            await client.end();
          }
          const res = await request("/rest/v1/rpc/available_day", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
          });
          assert.equal(res.status, 404);
        },
      );
      await check("slot, work and same-practitioner-day bounds", async () => {
        const schedule = (expected, periods) =>
          f.write("save_practitioner_schedule", {
            practitioner: f.mara,
            expected,
            week: Array.from({ length: 7 }, () => periods),
          });
        const grid = (n) =>
          sql(
            "update reserve_internal.operator_booking_policies set grid_minutes=" +
              n +
              " where staff_id='" +
              f.mara +
              "'",
          );
        grid(1);
        await schedule(1, [{ opens: 0, closes: 1440 }]);
        await get({ ...q(), date: "2026-11-09" }, 503); // More than 256 valid starts.
        const length = (n) => {
          sql(
            "update reserve_internal.services set duration_minutes=" +
              n +
              " where id='" +
              f.wheel +
              "'",
          );
          publish();
        };
        length(1441);
        await get({ ...q(), date: "2026-11-09" }, 503); // 1,440 anchors, zero valid starts.
        grid(20);
        assert.deepEqual(await starts({ ...q(), date: "2026-11-09" }), []); // No cross-midnight grant.
        length(60);
        await f.write("save_practitioner_schedule", {
          practitioner: f.mara,
          expected: 2,
          week: Array.from({ length: 7 }, (_, i) =>
            i === 0
              ? []
              : [
                  { opens: 540, closes: 720 },
                  { opens: 782, closes: 990 },
                ],
          ),
        });
      });
      await check(
        "bounded simultaneous reads and per-peer/business quota",
        async () => {
          const started = performance.now();
          const burst = await Promise.all(
            Array.from({ length: 8 }, () => globalThis.fetch(url(q()))),
          );
          assert(
            burst.some((r) => r.status === 200) &&
              burst.some((r) => r.status === 429),
          );
          assert(burst.every((r) => [200, 429].includes(r.status)));
          console.log(
            "advisory simultaneous requests",
            JSON.stringify({
              requests: burst.length,
              ok: burst.filter((r) => r.status === 200).length,
              limited: burst.filter((r) => r.status === 429).length,
              elapsed_ms: +(performance.now() - started).toFixed(1),
            }),
          );
          const responses = [];
          for (let i = 0; i < 41; i++)
            responses.push(
              (await globalThis.fetch(url({ ...q(), version: foreign.target })))
                .status,
            );
          assert.equal(responses.at(-1), 429);
          await delay(10100);
          await get();
        },
      );
      console.log("Published advisory acceptance groups passed:", n);
    });
  } finally {
    fixtureClock();
  }
  return f;
}
