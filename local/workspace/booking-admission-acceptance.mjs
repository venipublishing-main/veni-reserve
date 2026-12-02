import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import pg from "pg";
import { URLSearchParams } from "node:url";
import { listen } from "../published-catalogue/server.mjs";
import {
  rpc,
  ok,
  sql,
  newUser,
  authorize,
  request,
  uuid,
  withdrawClient,
  approveClient,
} from "../practitioner-schedules/fixture.mjs";
import {
  seed,
  configureHours,
  keyFile,
  decision,
  withdrawDecision,
  approve,
} from "../published-catalogue/fixture.mjs";
import { catalogue } from "../published-catalogue/contract.mjs";
import {
  dayReader,
  dayConnection,
} from "../published-catalogue/day-reader.mjs";
import { futureMonday } from "../published-catalogue/proposal-acceptance.mjs";
import {
  bookingTransport,
  reviewedRequest,
} from "../published-catalogue/public-booking.mjs";
import { connectAdmission } from "../published-catalogue/commit-fixture.mjs";
import { ensurePublicBookingFixture } from "./contact-public-fixture.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";
import { authority } from "./staff-link-upgrade-catalog.mjs";

const stack = process.argv[2];
ensurePublicBookingFixture(stack);
const f = await seed(false),
  { target, token } = f,
  slug = "admission-" + randomUUID().slice(0, 8);
decision(target);
const { version, customer } = await configureHours(f, slug);
sql(`insert into reserve_internal.booking_form_settings values('${target}',false,'email');
insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${target}','${customer}','Sky','Example')`);
const q = {
    slug,
    version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    automatic: false,
  },
  date = futureMonday();
const writer = bookingTransport(stack),
  reader = dayReader(stack);
const transactions = (s) =>
  sql("begin isolation level serializable;" + s + ";commit");
const config = async (who = token, id = target, cursor = null) =>
  rpc(who, "admission_configuration", { target: id, after_service: cursor });
const decide = async (action, d, who = token) => {
  for (let retries = 0; retries < 4; retries++) {
    const r = await rpc(who, "admission_decision", {
        target,
        action,
        review: null,
        ...d,
      }),
      v = await r.json();
    if (!["40001", "40P01"].includes(v.code)) return { ok: r.ok, v, retries };
  }
  throw Error("Serialization retries exhausted");
};
const pass = (r) => (assert.ok(r.ok, JSON.stringify(r.v)), r.v);
const deny = (r, reason) => (
  assert.equal(r.ok, false),
  assert.equal(r.v.message, reason)
);
const proposal = (expected, value) => ({
  expected,
  proposal: value,
  request_key: randomUUID(),
});
const offer = async (expected, value, who = token) => {
  const d = proposal(expected, value);
  return { ...d, review: pass(await decide("review", d, who)).review };
};
const business = (mode, suspended = false) => ({ mode, suspended });
const override = (mode) => ({ service: f.wheel, mode });
const samples = new Map();
async function measure(name, i, fn) {
  const t = performance.now(),
    r = await fn();
  if (i >= 2) {
    if (!samples.has(name)) samples.set(name, []);
    samples
      .get(name)
      .push([performance.now() - t, r?.retries ?? (r?.attempt ?? 1) - 1]);
  }
  return r;
}
const configValue = async () => ok(await config());
const change = async (value, who = token) =>
  pass(
    await decide(
      "commit",
      await offer((await configValue()).business.revision, value, who),
      who,
    ),
  );
const operational = () =>
  snapshot(
    relations().filter((t) =>
      /\.(?:customers|customer_profiles|appointments|public_booking_principals|public_booking_receipts|appointment_history|booking_participants|booking_people_context|booking_answers|booking_consent_evidence|appointment_outbox)$/.test(
        t,
      ),
    ),
  );
async function hold(db, statement, params, other) {
  let pending;
  await db.connect();
  try {
    await db.query("begin isolation level serializable");
    const result = await statement(db, params);
    const {
      rows: [{ pid }],
    } = await db.query("select pg_backend_pid() pid");
    pending = other();
    const deadline = Date.now() + 15000;
    while (
      sql(
        `select exists(select from pg_stat_activity where ${Number(pid)}=any(pg_blocking_pids(pid)))`,
      ) !== "t"
    ) {
      assert.ok(Date.now() < deadline, "Expected waiting transaction");
      await delay(20);
    }
    await db.query("commit");
    return [result, await pending];
  } finally {
    await db.query("rollback");
    await db.end();
    await pending;
  }
}
try {
  const form = await reader.form(q),
    dto = await catalogue(readFileSync(keyFile, "utf8"), q),
    day = await reader.read({ q, date });
  const req = (start) =>
    reviewedRequest(
      {
        selected: { q, date, start },
        people: {
          mode: "self",
          first: "Sky",
          last: "Guest",
          email: "guest@example.invalid",
        },
        answers: {},
      },
      dto,
      form,
    );
  const prepared = async (start) =>
    writer.prepare(slug, {
      ...req(start),
      admission: (await writer.admission(q)).revision,
    });
  if (process.argv.includes("--upgrade")) {
    const historic = await writer.prepare(slug, req(day.starts[0])),
      stale = await writer.prepare(slug, req(day.starts[1]));
    const saved = await writer.commit(slug, historic);
    assert.ok(saved.ok, JSON.stringify(saved));
    const tabs = relations().filter(
        (t) => t !== "reserve_internal.public_booking_principals",
      ),
      data = snapshot(tabs),
      acl = authority();
    const principals = () =>
      sql(
        "select md5(coalesce(string_agg((to_jsonb(p)-array['admission_revision','reviewed_service'])::text,',' order by tenant_id,id),'')) from reserve_internal.public_booking_principals p",
      );
    const ids = principals();
    execFileSync(
      process.execPath,
      [
        "local/workspace/install-agenda.mjs",
        stack,
        "20261202150858_reserve_booking_admission.sql",
      ],
      { stdio: "inherit" },
    );
    assert.equal(snapshot(tabs), data);
    assert.equal(principals(), ids);
    const after = authority();
    for (const k of Object.keys(acl)) {
      assert.deepEqual(
        acl[k].filter((x) => !after[k].includes(x)),
        [],
        k,
      );
      const added = after[k].filter((x) => !acl[k].includes(x));
      const expected = {
        functions:
          /^(public\.reserve_admission_|reserve_internal\.(admission_|booking_admission|enforce_public_admission))/,
        memberships:
          /^reserve_admission_(reader|manager)\|postgres\|supabase_admin\|t\|f\|f$/,
        grants: /^$/,
        schemas: /\|reserve_admission_(reader|manager)\|USAGE\|f$/,
        columns: /\|reserve_admission_(reader|manager)\|(SELECT|INSERT)\|f$/,
        execute: /\|(reserve_admission_manager|authenticated)\|EXECUTE\|f$/,
        policies: /\|admission_[^|]+\|/,
      };
      for (const x of added) assert.match(x, expected[k]);
      if (k === "execute")
        assert.deepEqual(
          added
            .filter((x) => x.includes("|authenticated|"))
            .map((x) => x.split("(")[0])
            .sort(),
          [
            "public.reserve_admission_configuration",
            "public.reserve_admission_decision",
            "reserve_internal.admission_configuration",
            "reserve_internal.admission_decision",
          ],
        );
    }
    connectAdmission();
    assert.deepEqual(
      await writer.recover(slug, historic.key, historic.secret),
      saved.confirmation,
    );
    assert.deepEqual(
      (await writer.commit(slug, historic)).confirmation,
      saved.confirmation,
    );
    assert.equal(
      (await writer.commit(slug, stale)).reason,
      "admission_changed",
    );
    console.log(
      "PASS populated 51→52, existing rows, authorization delta, original public receipt and retired ticket",
    );
  }
  connectAdmission();
  const empty = await configValue();
  assert.equal(empty.business.effective, "STAFF_ONLY");
  assert.equal(empty.business.revision, 0);
  assert.equal(empty.services.length, 3);
  assert.deepEqual(empty.history, []);
  const checkPublicPage = async (start, status, message) => {
    const server = await listen(readFileSync(keyFile, "utf8").trim(), 0, stack);
    try {
      const params = new URLSearchParams({
        version,
        service: q.service,
        location: q.location,
        staff: q.staff,
        date,
        start,
      });
      const r = await globalThis.fetch(
        "http://127.0.0.1:" +
          server.address().port +
          "/proposal/" +
          slug +
          "?" +
          params,
        { redirect: "manual" },
      );
      assert.equal(r.status, status);
      if (message) assert.match(await r.text(), message);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  };
  const blocked = operational();
  await checkPublicPage(day.starts[2], 409, /Contact the practice/);
  await assert.rejects(prepared(day.starts[2]), /admission_changed/);
  assert.equal(operational(), blocked);
  const peerUser = await newUser(),
    peer = await authorize(f.client, peerUser.token),
    member = randomUUID(),
    role = randomUUID();
  assert.equal((await config(peer)).status, 403);
  assert.equal((await config(token, randomUUID())).status, 403);
  const anon = await request("/rest/v1/rpc/reserve_admission_configuration", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ target, after_service: null }),
  });
  assert.ok([401, 403].includes(anon.status));
  const { SERVICE_ROLE_KEY: localServiceRole } = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "node_modules/supabase/dist/supabase.js",
        "status",
        "--workdir",
        stack,
        "-o",
        "json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  assert.equal((await config(localServiceRole)).status, 403);
  const serviceDecision = await decide(
    "review",
    proposal(0, business("INSTANT")),
    localServiceRole,
  );
  assert.equal(serviceDecision.ok, false);
  assert.equal(serviceDecision.v.code, "42501");
  transactions(`insert into reserve.users(id) values('${peerUser.id}');
    insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${peerUser.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${target}','CUSTOM','admission_manager','Admission manager')`);
  const assign = (id) =>
    transactions(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${id}')`,
    );
  const caps = (rights) =>
    transactions(
      `delete from reserve.role_permissions where role_id='${role}';insert into reserve.role_permissions values ${rights.map((x) => `('${role}','${x}')`).join(",")}`,
    );
  for (const n of [3, 4]) {
    assign("10000000-0000-4000-8000-00000000000" + n);
    assert.equal((await config(peer)).status, 403);
  }
  assign("10000000-0000-4000-8000-000000000002");
  const admin = await offer(0, business("STAFF_ONLY"), peer);
  const twins = await Promise.all([
    decide("commit", admin, peer),
    decide("commit", admin, peer),
  ]);
  assert.deepEqual(pass(twins[0]), pass(twins[1]));
  assert.equal(twins[0].v.membership, member);
  assign(role);
  for (const rights of [
    ["tenant.settings_manage"],
    ["tenant.read", "booking_policies.record", "appointments.create"],
  ]) {
    caps(rights);
    deny(await decide("receipt", admin, peer), "unauthorized");
  }
  caps(["tenant.read", "tenant.settings_manage"]);
  assert.deepEqual(pass(await decide("receipt", admin, peer)), twins[0].v);
  const unknown = proposal(1, { service: randomUUID(), mode: "INSTANT" });
  deny(await decide("review", unknown), "service_unavailable");
  const foreign = await seed(false);
  assert.equal((await config(token, foreign.target)).status, 403);
  deny(
    await decide(
      "review",
      proposal(1, { service: foreign.wheel, mode: "INSTANT" }),
    ),
    "service_unavailable",
  );
  deny(
    await decide("review", proposal(1, business("STAFF_ONLY"))),
    "unchanged_policy",
  );
  for (const r of [
    "anon",
    "authenticated",
    "service_role",
    "reserve_sample_commit_transport",
  ]) {
    assert.equal(
      sql(
        `select has_any_column_privilege('${r}','reserve_internal.booking_admission_changes','select,insert,update')`,
      ),
      "f",
    );
    assert.equal(
      sql(
        `select bool_or(has_function_privilege('${r}',oid,'execute')) from pg_proc where pronamespace='reserve_internal'::regnamespace and proname in ('admission_stamp','booking_admission','enforce_public_admission')`,
      ),
      "f",
    );
    if (r !== "authenticated")
      assert.equal(
        sql(
          `select bool_or(has_function_privilege('${r}',oid,'execute')) from pg_proc where pronamespace='public'::regnamespace and proname in ('reserve_admission_configuration','reserve_admission_decision')`,
        ),
        "f",
      );
  }
  const a = await offer(1, business("INSTANT")),
    b = await offer(1, business("APPROVAL_REQUIRED"), peer);
  const race = await Promise.all([
    decide("commit", a),
    decide("commit", b, peer),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  deny(
    race.find((r) => !r.ok),
    "stale_revision",
  );
  const winner = race[0].ok ? a : b;
  deny(
    await decide(
      "receipt",
      { ...winner, proposal: business("STAFF_ONLY") },
      race[0].ok ? token : peer,
    ),
    "request_conflict",
  );
  withdrawClient(f.client);
  try {
    deny(await decide("receipt", admin, peer), "unauthorized");
  } finally {
    approveClient(f.client);
  }
  await change(override("INSTANT"), peer);
  const peerSession=uuid(JSON.parse(Buffer.from(peer.split(".")[1],"base64url")).session_id);
  assert.equal(sql(`delete from auth.sessions where id='${peerSession}' and user_id='${peerUser.id}' and oauth_client_id='${f.client.client_id}' returning id`),peerSession);
  deny(await decide("receipt", admin, peer), "unauthorized");
  const cfg = await configValue(),
    d = await offer(cfg.business.revision, override("STAFF_ONLY"));
  for (const [table, verb] of [
    ["booking_admission_changes", "insert"],
    ["operator_booking_gates", "update"],
  ]) {
    sql(`create function reserve_internal.admission_abort_fixture() returns trigger language plpgsql as $$begin raise exception 'rollback fixture';end$$;
    create trigger inject_abort after ${verb} on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.admission_abort_fixture()`);
    try {
      assert.equal((await decide("commit", d)).ok, false);
      assert.deepEqual(await configValue(), cfg);
      assert.deepEqual(pass(await decide("receipt", d)), { recorded: false });
    } finally {
      sql(
        "drop trigger inject_abort on reserve_internal." +
          table +
          ";drop function reserve_internal.admission_abort_fixture()",
      );
    }
  }
  const start = day.starts.at(-1),
    legit = await prepared(start),
    changeFirst = await offer(cfg.business.revision, override("STAFF_ONLY"));
  await checkPublicPage(start, 303);
  const [receipt, changed] = await hold(
    new pg.Client({
      ...dayConnection(stack),
      user: "reserve_sample_commit_transport",
      password: readFileSync(
        join(stack, "commit-transport-key"),
        "utf8",
      ).trim(),
    }),
    async (db, t) =>
      (
        await db.query(
          "select reserve_sample.commit_booking($1,$2,$3,$4,$5,$6) v",
          [slug, t.actor, t.key, t.secret, t.request, t.ticket],
        )
      ).rows[0].v,
    legit,
    () => decide("commit", changeFirst),
  );
  pass(changed);
  assert.deepEqual(
    await writer.recover(slug, legit.key, legit.secret),
    receipt,
  );
  console.log(
    "PASS policy manager blocked behind committed restricted public transaction",
  );
  await change(override("INSTANT"));
  const pending = await prepared(day.starts.at(-3)),
    prior = operational();
  const pause = await offer(
    (await configValue()).business.revision,
    business("INSTANT", true),
  );
  const [, denied] = await hold(
    new pg.Client({
      ...dayConnection(stack),
      user: "postgres",
      password: "postgres",
    }),
    async (db, d) => {
      await db.query("set local role authenticated");
      await db.query("select set_config('request.jwt.claims',$1,true)", [
        Buffer.from(token.split(".")[1], "base64url").toString(),
      ]);
      return (
        await db.query(
          "select public.reserve_admission_decision($1,$2,$3,$4,'commit',$5) v",
          [target, d.expected, d.request_key, d.proposal, d.review],
        )
      ).rows[0].v;
    },
    pause,
    () => writer.commit(slug, pending),
  );
  assert.equal(denied.reason, "admission_changed");
  await checkPublicPage(day.starts.at(-3), 409, /temporarily suspended/);
  assert.equal(operational(), prior);
  assert.deepEqual(
    await writer.recover(slug, legit.key, legit.secret),
    receipt,
  );
  await change(business("INSTANT"));
  assert.equal(
    (await writer.commit(slug, pending)).reason,
    "admission_changed",
  );
  const newTicket = await prepared(day.starts.at(-3));
  assert.equal(
    (
      await writer.commit(slug, {
        ...pending,
        ticket: { ...pending.ticket, revision: newTicket.ticket.revision },
      })
    ).ok,
    false,
  );
  for (const mode of ["APPROVAL_REQUIRED", "STAFF_ONLY"]) {
    await change(override(mode));
    assert.equal((await writer.admission(q)).effective, mode);
    await checkPublicPage(
      day.starts.at(-3),
      409,
      mode === "APPROVAL_REQUIRED"
        ? /Public requests are not yet available/
        : /Contact the practice/,
    );
    await assert.rejects(prepared(day.starts.at(-3)), /admission_changed/);
    assert.equal(operational(), prior);
  }
  await change(override(null));
  assert.equal((await writer.admission(q)).effective, "INSTANT");
  await change(business("APPROVAL_REQUIRED"));
  assert.equal((await writer.admission(q)).effective, "APPROVAL_REQUIRED");
  withdrawDecision(target);
  try {
    assert.deepEqual(
      await writer.recover(slug, legit.key, legit.secret),
      receipt,
    );
    assert.equal(await writer.admission(q), null);
  } finally {
    decision(target);
  }
  sql(`delete from reserve_sample.publication where tenant_id='${target}'`);
  assert.deepEqual((await writer.commit(slug, legit)).confirmation, receipt);
  console.log(
    "PASS restricted writer blocked behind policy transaction, ABA, precedence, denied writes, entitlement and publication withdrawal recovery",
  );
  // Use a separate fresh publication generation for throughput samples.
  q.version = approve(target, slug);
  let revision = (await configValue()).business.revision;
  for (let i = 0; i < 32; i++) {
    const c = await measure("policy read", i, configValue);
    assert.equal(c.business.revision, revision);
    const prop = proposal(revision, business(i % 2 ? "STAFF_ONLY" : "INSTANT"));
    const reviewed = pass(
        await measure("policy review", i, () => decide("review", prop)),
      ),
      cmd = { ...prop, review: reviewed.review };
    const saved = pass(
      await measure("policy commit", i, () => decide("commit", cmd)),
    );
    assert.deepEqual(
      pass(await measure("policy receipt", i, () => decide("receipt", cmd))),
      saved,
    );
    deny(
      await measure("revision conflict", i, () =>
        decide("review", { ...prop, request_key: randomUUID() }),
      ),
      "stale_revision",
    );
    revision++;
  }
  await change(business("INSTANT"));
  for (let i = 0; i < 32; i++) {
    // Each new public decision uses an available start on a separate local working day.
    const d = new Date(date + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + Math.floor(i / 4) * 7 + 1);
    const on_date = d.toISOString().slice(0, 10),
      slots = await reader.read({ q, date: on_date });
    const start = slots.starts[0];
    assert.ok(start);
    const p = {
      ...req(start),
      date: on_date,
      version: q.version,
      admission: (await writer.admission(q)).revision,
    };
    const ticket = await writer.prepare(slug, p);
    const booked = await measure("public commit", i, () =>
      writer.commit(slug, ticket),
    );
    assert.ok(booked.ok, JSON.stringify(booked));
  }
  await change(business("STAFF_ONLY", true));
  const scope = { target, service: f.wheel, location: f.river, customer };
  async function operator(name, args) {
    for (let retries = 0; retries < 4; retries++) {
      const r = await rpc(token, name, args),
        v = await r.json();
      if (!["40001", "40P01"].includes(v.code)) {
        assert.ok(r.ok, JSON.stringify(v));
        return { v, retries };
      }
    }
    throw Error("Unresolved operator transaction");
  }
  for (let i = 0; i < 33; i++) {
    const d = new Date(date + "T12:00:00Z");
    d.setUTCDate(d.getUTCDate() + Math.floor(i / 4) * 7 + 2);
    const slots = await reader.read({ q, date: d.toISOString().slice(0, 10) });
    const args = { ...scope, practitioner: f.mara, start_ms: slots.starts[0] };
    let reviewOp = "creation_review",
      commitOp = "commit_creation";
    if (i === 32) {
      const item = randomUUID();
      transactions(`insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${target}','${item}','question',true);
      insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,kind,wording,required) values('${target}','${item}',1,'question','yes_no','Synthetic arrival question',true);
      update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${target}' and id='${item}'`);
      const form = await operator("creation_requirements", scope);
      args.capture = {
        version: form.v.version,
        channel: "in_person",
        destination: "desk@example.invalid",
        responses: [{ key: "item_" + item + "_1", value: false }],
      };
      reviewOp = "review_booking";
      commitOp = "commit_assisted_creation";
    }
    const { v } = await operator(reviewOp, args);
    const cmd = {
      ...args,
      review: v.review,
      request_key: randomUUID(),
      receipt_only: false,
    };
    const save = () => operator(commitOp, cmd);
    const result =
      i === 32
        ? await save()
        : await measure("operator commit under suspension", i, save);
    assert.deepEqual(
      (await operator(commitOp, { ...cmd, receipt_only: true })).v,
      result.v,
    );
  }
  console.log(
    "PASS authorized operator and assisted booking with suspended STAFF_ONLY admission",
  );
  for (const [scenario, values] of samples) {
    const times = values.map((x) => x[0]).sort((a, b) => a - b),
      n = times.length;
    assert.equal(n, 30);
    console.log(
      "ADMISSION_BENCH",
      JSON.stringify({
        scenario,
        n,
        median: (times[14] + times[15]) / 2,
        p95: times[28],
        max: times[29],
        timeouts: 0,
        retries: values.reduce((t, v) => t + v[1], 0),
      }),
    );
  }
} finally {
  await reader.close();
  await writer.close();
}
