// Run on a freshly installed, disposable v45 reserve_m32_local project.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import pg from "pg";
import process from "node:process";
import { measureMatchedMove } from "./named-preview-upgrade.mjs";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { URL } from "node:url";
import { performance } from "node:perf_hooks";
import {
  at,
  committed,
  fixedCommitClock,
  withEngine,
} from "../practitioner-schedules/engine-fixture.mjs";
import { request, sql } from "../practitioner-schedules/fixture.mjs";

const candidate = readFileSync(
  new URL(
    "../../integration/veni-publishing/supabase/migrations/20261128035927_reserve_named_preview_snapshot.sql",
    import.meta.url,
  ),
  "utf8",
);
const functions = [
  "resolve_booking_assignment(uuid,uuid,uuid,bigint,text,uuid,uuid)",
  "named_move_day(uuid,uuid,integer,date,uuid)",
];
const definitions = () =>
  functions
    .map((name) =>
      sql(
        "select pg_get_functiondef('reserve_internal." +
          name +
          "'::regprocedure)",
      ),
    )
    .join(";\n");
const install = (defs) =>
  sql(
    "begin; grant reserve_lifecycle_executor to postgres;" +
      defs +
      ";revoke reserve_lifecycle_executor from postgres;commit",
  );
assert.equal(
  sql(
    "select count(*),max(version) from supabase_migrations.schema_migrations",
  ),
  "45|20261127110650",
);
assert.equal(sql("select count(*) from reserve_internal.appointments"), "0");
const baseline = definitions();
assert.ok(!baseline.includes("named_preview_projection"));
const report = (kind, data) => console.log(kind, JSON.stringify(data));

async function call(f, name, args) {
  const start = performance.now();
  const res = await request("/rest/v1/rpc/reserve_" + name, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + f.token,
    },
    body: JSON.stringify({ target: f.target, ...args }),
    signal: globalThis.AbortSignal.timeout(30000),
  });
  const body = await res.text();
  return {
    ms: performance.now() - start,
    bytes: Buffer.byteLength(body),
    status: res.status,
    data: JSON.parse(body),
  };
}
function success(result) {
  assert.equal(result.status, 200, JSON.stringify(result.data));
  return result.data;
}
async function setup(f, size, zone, grid, duration, offset) {
  await f.setZone(zone);
  await f.services[0].save({ duration_minutes: duration });
  for (let i = 0; i < size; i++) await f.add();
  sql(
    "update reserve_internal.operator_booking_policies set grid_minutes=" +
      grid +
      " where tenant_id='" +
      f.target +
      "'",
  );
  const stamp = (day, hour) => at(day, hour - offset);
  const book = async (person, day, hour) =>
    committed(await f.create(f.proposal(stamp(day, hour), person)))
      .appointment_id;
  const [source, dest] = f.people;
  const id = await book(source, 9, 9);
  await book(dest, 9, 10);
  for (const hour of [1, 3, 5, 7, 9, 11, 14, 16, 18, 20])
    await book(dest, 10, hour);
  for (const person of f.people.slice(2))
    for (const hour of [8, 14]) await book(person, 10, hour);
  const control = await book(source, 12, 9);
  const day = (booking, on_date, destination, expected = 1) => ({
    booking,
    on_date,
    destination,
    expected,
  });
  const named = (date, destination = dest) => day(id, date, destination);
  const roster = { booking: id, expected: 1 };
  const preview = success(
    await call(f, "named_move_day", day(control, "2026-11-12", dest)),
  );
  const move = (booking, expected, practitioner, start_ms, review) => ({
    booking,
    expected,
    practitioner,
    start_ms,
    review,
    service: f.service,
    location: f.location,
    request_key: randomUUID(),
    receipt_only: false,
  });
  const command = move(control, 1, dest, stamp(12, 9), preview.review);
  const receipt = success(await call(f, "move_scheduled_appointment", command));
  const counts = JSON.parse(
    sql(
      "select jsonb_build_object(" +
        [
          "staff_members",
          "services",
          "locations",
          "eligibility_links",
          "appointments",
          "appointment_history",
          "appointment_mutation_receipts",
        ]
          .map(
            (t) =>
              "'" +
              t +
              "',(select count(*) from reserve_internal." +
              t +
              " where tenant_id='" +
              f.target +
              "')",
          )
          .join(",") +
        ")",
    ),
  );
  report("fixture", {
    zone,
    grid,
    duration,
    scheduledPractitioners: size,
    counts,
  });
  return {
    f,
    source,
    dest,
    id,
    named,
    roster,
    day,
    stamp,
    move,
    control,
    revision: 2,
    command: { ...command, receipt_only: true },
    receipt,
  };
}

const q = (value) => "'" + String(value).replaceAll("'", "''") + "'";
function trace(ctx, arm) {
  const args = ctx.named("2026-11-10");
  const claims = Buffer.from(ctx.f.token.split(".")[1], "base64url").toString();
  // Instrumentation privileges only enable tracking. The measured call runs as
  // authenticated with the same live OAuth claims used for PostgREST.
  const input = `begin;set local track_functions='all';load 'auto_explain';
    set local auto_explain.log_level=notice;set local auto_explain.log_min_duration=1;
    set local auto_explain.log_nested_statements=on;set local auto_explain.log_analyze=on;
    set local auto_explain.log_format=json;set local role authenticated;
    select length(set_config('request.jwt.claims',${q(claims)},true));
    select length(public.reserve_named_move_day(${[ctx.f.target, args.booking, 1, args.on_date, args.destination].map(q).join(",")})::text);
    reset role;
    select coalesce(jsonb_agg(jsonb_build_array(funcname,calls,total_time,self_time) order by funcname),'[]')
    from pg_stat_xact_user_functions where calls>0 and schemaname in ('reserve_internal','public');rollback;`;
  // Read notices separately. Never include JWTs or raw plans in the report.
  const plain = spawnTrace(
    input.replace(
      /load 'auto_explain';[\s\S]*?set local role authenticated;/,
      "set local role authenticated;",
    ),
  );
  const traced = spawnTrace(input);
  const stats = JSON.parse(plain.stdout.trim().split(/\r?\n/).at(-1));
  assert.ok(stats.some(([name]) => name === "read_service_day"));
  report("functions", { arm, stats });
  const plans = [];
  const labels = [];
  for (const match of traced.stderr.matchAll(
    /duration: ([\d.]+) ms\s+plan:\s*(\{[\s\S]*?\n\})/g,
  )) {
    const p = JSON.parse(match[2]);
    if (
      p["Query Text"]?.trimStart().startsWith("select s.name as service_name")
    )
      labels.push(Number(match[1]));
    if (!p["Query Text"]?.trimStart().startsWith("with periods as")) continue;
    const walk = (n) => ({
      node: n["Node Type"],
      relation: n["Relation Name"],
      index: n["Index Name"],
      rows: n["Actual Rows"],
      loops: n["Actual Loops"],
      ms: n["Actual Total Time"],
      children: n.Plans?.map(walk),
    });
    plans.push({ ms: Number(match[1]), tree: walk(p.Plan) });
  }
  assert.equal(
    plans.length,
    1,
    "expected one actual candidate grid/occupancy plan",
  );
  report("grid", { arm, plans, assignmentLabelQueryMs: labels });
}

function spawnTrace(input) {
  const result = spawnSync(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_reserve_m32_local",
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
    ],
    { input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  assert.equal(result.status, 0, "authenticated SQL trace failed");
  return result;
}

async function compare(small, moderate) {
  const scenarios = [];
  for (const [practice, c, other] of [
    ["small", small, moderate],
    ["moderate", moderate, small],
  ]) {
    const add = (label, name, args, peer) =>
      scenarios.push({ label: practice + " " + label, c, name, args, peer });
    add("time only", "appointment_move_day", {
      booking: c.id,
      expected: 1,
      on_date: "2026-11-10",
    });
    add("roster", "move_practitioners", c.roster);
    add("sparse", "named_move_day", c.named("2026-11-09"));
    add("dense", "named_move_day", c.named("2026-11-10"));
    add("same tenant overlap", "named_move_day", c.named("2026-11-10"), c);
    add(
      "independent tenant overlap",
      "named_move_day",
      c.named("2026-11-10"),
      other,
    );
    add("historic receipt", "move_scheduled_appointment", c.command);
  }
  const expectations = new Map();
  const blockSamples = new Map();
  const series = new Map();
  function measure(label, arm, result) {
    const key = arm + " " + label;
    if (!series.has(key)) series.set(key, []);
    series.get(key).push({ ms: result.ms, bytes: result.bytes });
    if (!blockSamples.has(label)) blockSamples.set(label, []);
    blockSamples.get(label).push(result.ms);
  }
  // Both tenants already hold genuine reviewed receipts. Swapping only function
  // definitions preserves all measured identities, sessions and operational rows.
  const db = new pg.Client({
    host: "127.0.0.1",
    port: 59422,
    user: "postgres",
    password: "postgres",
    database: "postgres",
  });
  const commitControl = process.argv.includes("--commit-control");
  const controlDay = commitControl
    ? success(
        await call(moderate.f, "named_move_day", moderate.named("2026-11-10")),
      )
    : null;
  const fixedMove = controlDay && [
    moderate.f.target,
    moderate.id,
    1,
    randomUUID(),
    moderate.f.service,
    moderate.f.location,
    moderate.dest,
    controlDay.starts[0],
    controlDay.review,
  ];
  await db.connect();
  try {
    sql(candidate);
  } catch (error) {
    await db.end();
    throw error;
  }
  try {
    const optimized = definitions();
    for (const [block, arm] of [
      "v45",
      "candidate",
      "candidate",
      "v45",
    ].entries()) {
      install(arm === "v45" ? baseline : optimized);
      if (fixedMove) {
        const { timings, decision } = await measureMatchedMove(
          db,
          moderate.f.token,
          fixedMove,
          1,
          15,
        );
        if (block === 0) expectations.set("rolled-back move", decision);
        assert.deepEqual(decision, expectations.get("rolled-back move"));
        for (const ms of timings)
          measure("matched move SQL", arm, {
            ms,
            bytes: Buffer.byteLength(JSON.stringify(decision)),
          });
        report("block", {
          block,
          arm,
          medians: { "matched move SQL": timings.sort((a, b) => a - b)[7] },
        });
        blockSamples.clear();
        continue;
      }
      if (block < 2) {
        trace(moderate, arm);
        await edgeParity(moderate, small, arm, expectations);
      }
      for (const s of scenarios) {
        for (let i = 0; i < 16; i++) {
          const companion = s.peer
            ? call(s.peer.f, "named_move_day", s.peer.named("2026-11-09"))
            : null;
          const [result, parallel] = await Promise.all([
            call(s.c.f, s.name, s.args),
            companion,
          ]);
          if (parallel) {
            const peerLabel =
              s.peer === small ? "small sparse" : "moderate sparse";
            const dto = success(parallel);
            if (!expectations.has(peerLabel)) expectations.set(peerLabel, dto);
            assert.deepEqual(dto, expectations.get(peerLabel), peerLabel);
          }
          const dto = success(result);
          if (s.name === "move_scheduled_appointment")
            assert.deepEqual(dto, s.c.receipt);
          if (!expectations.has(s.label)) expectations.set(s.label, dto);
          assert.deepEqual(dto, expectations.get(s.label), s.label);
          if (i > 0) measure(s.label, arm, result);
        }
      }
      await db.query("begin read only");
      try {
        await db.query("set local role authenticated");
        await db.query("select set_config('request.jwt.claims',$1,true)", [
          Buffer.from(moderate.f.token.split(".")[1], "base64url").toString(),
        ]);
        for (let i = 0; i < 16; i++) {
          const begin = performance.now();
          const result = await db.query(
            "select public.reserve_named_move_day($1,$2,$3,$4,$5) as dto",
            [moderate.f.target, moderate.id, 1, "2026-11-10", moderate.dest],
          );
          const elapsed = performance.now() - begin;
          const dto = result.rows[0].dto;
          assert.deepEqual(dto, expectations.get("moderate dense"));
          if (i > 0)
            measure("moderate dense direct SQL", arm, {
              ms: elapsed,
              bytes: Buffer.byteLength(JSON.stringify(dto)),
            });
        }
      } finally {
        await db.query("rollback");
      }
      // Equivalent directions in each block. Each successful HTTP mutation requires
      // its actual advancing revision and fresh digest. Historic receipt stays fixed.
      const c = small;
      for (let i = 0; i < 16; i++) {
        const person = i % 2 ? c.dest : c.source;
        const dto = success(
          await call(
            c.f,
            "named_move_day",
            c.day(c.control, "2026-11-12", person, c.revision),
          ),
        );
        const args = c.move(
          c.control,
          c.revision,
          person,
          c.stamp(12, 9),
          dto.review,
        );
        const result = await call(c.f, "move_scheduled_appointment", args);
        assert.equal(success(result).revision, ++c.revision);
        if (i > 0) measure("small commit", arm, result);
      }
      const medians = Object.fromEntries(
        [...blockSamples].map(([label, values]) => [
          label,
          values.sort((a, b) => a - b)[7],
        ]),
      );
      report("block", { block, arm, medians });
      blockSamples.clear();
    }
    for (const [scenario, values] of series) {
      assert.equal(values.length, 30);
      const ms = values.map((x) => x.ms).sort((a, b) => a - b);
      report("measurement", {
        scenario,
        warmups: 2,
        n: 30,
        median: (ms[14] + ms[15]) / 2,
        p95: ms[28],
        max: ms[29],
        timeouts: 0,
        retries: 0,
        bytes: [
          Math.min(...values.map((x) => x.bytes)),
          Math.max(...values.map((x) => x.bytes)),
        ],
      });
    }
  } finally {
    try {
      install(
        baseline +
          ";drop function reserve_internal.named_preview_projection(uuid,uuid,integer,date,uuid),reserve_internal.booking_assignment_snapshot(uuid,uuid,uuid,uuid,bigint,jsonb,text,integer),reserve_internal.require_live_booking_window(bigint,text,integer,integer)",
      );
    } finally {
      await db.end();
    }
  }
}

async function edgeParity(c, other, arm, expected) {
  const opts = c.named("2026-11-10");
  const save = (label, r) => {
    const value = { data: r.data, status: r.status };
    if (arm === "v45") expected.set(label, value);
    else assert.deepEqual(value, expected.get(label), label);
  };
  for (const [label, fields, status] of [
    ["DST repeated", { on_date: "2026-11-01" }, 200],
    ["DST skipped", { on_date: "2026-03-08" }, 200],
    ["foreign destination", { destination: other.dest }, 409],
    ["foreign subject", { booking: other.id }, 409],
    ["stale revision", { expected: 2 }, 409],
    ["invalid date", { on_date: "2150-01-01" }, 400],
  ]) {
    const result = await call(c.f, "named_move_day", { ...opts, ...fields });
    assert.equal(result.status, status, JSON.stringify(result.data));
    save(label, result);
  }
  const first = success(await call(c.f, "named_move_day", opts)).starts[0];
  const clock = sql(
    "select pg_get_functiondef('reserve_internal.operator_commit_time()'::regprocedure)",
  );
  try {
    for (const delta of [0, 1])
      await fixedCommitClock(async () => {
        const r = await call(c.f, "named_move_day", opts);
        assert.equal(r.status, delta ? 409 : 200, JSON.stringify(r.data));
        if (delta) assert.equal(r.data.message, "booking_window");
        save("notice " + delta, r);
      }, first + delta);
  } finally {
    sql(clock);
  }
  report("parity", {
    arm,
    firstStartBoundary: "inclusive equality; +1ms denied",
    cases: 8,
  });
}

await withEngine(async (one) =>
  withEngine(async (two) =>
    fixedCommitClock(async () => {
      const small = await setup(one, 3, "Africa/Johannesburg", 15, 30, 2);
      const moderate = await setup(two, 10, "America/New_York", 20, 40, -5);
      await compare(small, moderate);
    }),
  ),
);
