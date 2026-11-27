import process from "node:process";
import { measureDays } from "./day-performance.mjs";
import { availabilityAcceptance } from "./availability-acceptance.mjs";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import console from "node:console";
import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import { URLSearchParams } from "node:url";
import { approveClient, withdrawClient, rpc, request, sql } from "../practitioner-schedules/fixture.mjs";
import { approve, decision, withdrawDecision, install, keyFile, seed, slug } from "./fixture.mjs";
import { listen } from "./server.mjs";

if (process.argv.includes("--installed-catalogue")) {
  assert.equal(sql("select count(*) from reserve_sample.publication"), "0");
} else {
  install();
}
const foreign = await seed(false);
const f = await seed();
const server = await listen(readFileSync(keyFile, "utf8"));
const origin = "http://127.0.0.1:" + server.address().port;
const root = "/catalogue/" + slug;
const cases = [];
async function check(name, run) {
  await run();
  cases.push(name);
  console.log("PASS", name);
}
async function get(path, options = {}) {
  const response = await globalThis.fetch(origin + path, {
    redirect: "manual",
    ...options,
    headers: { Accept: "application/json", ...options.headers },
  });
  assert.match(response.headers.get("cache-control"), /no-store/);
  assert.match(response.headers.get("x-robots-tag"), /noindex/);
  assert.equal(response.headers.get("location"), null);
  return { status: response.status, body: await response.json() };
}
async function read(path = root) {
  const result = await get(path);
  assert.equal(result.status, 200, path);
  return result.body;
}
async function unavailable(path = root, status = 404) {
  assert.deepEqual(
    await get(path),
    { status, body: { error: "unavailable" } },
    path,
  );
}
let version;
function path(fields = {}) {
  return root + "?" + new URLSearchParams({ version, ...fields });
}
function publish() {
  version = approve(f.target);
}
function change(statement) {
  sql("begin isolation level serializable;" + statement + ";commit");
}
async function modified(update, undo, run) {
  change(update);
  await unavailable(); // The canonical edit withdrew the previously reviewed version.
  publish();
  try {
    await run();
  } finally {
    change(undo);
    publish();
  }
}
function update(table, where, assignment) {
  return (
    "update reserve_internal." +
    table +
    " set " +
    assignment +
    " where tenant_id='" +
    f.target +
    "' and " +
    where
  );
}
function link(kind, filters, assignment) {
  return update(
    "eligibility_links",
    "kind='" +
      kind +
      "' and " +
      Object.entries(filters)
        .map(([column, value]) => column + "='" + value + "'")
        .join(" and "),
    assignment,
  );
}
const wheel = () => path({ service: f.wheel }),
  atRiver = () => ({ service: f.wheel, location: f.river });
const id = (value) => "id='" + value + "'";
try {
  await check(
    "published business, allowlisted profile and service-first context",
    async () => {
      const dto = await read();
      version = dto.version;
      assert.deepEqual(dto.business, {
        name: "Alder Clay Studio",
        locale: "en-ZA",
        timezone: "Africa/Johannesburg",
        staffSingular: "Tutor",
        staffPlural: "Tutors",
      });
      assert.deepEqual(
        dto.services.map((s) => s.id),
        [f.wheel, f.hand, f.consult],
      );
      assert.deepEqual(dto.selection, {});
      assert.deepEqual(Object.keys(dto).sort(), [
        "business",
        "selection",
        "services",
        "version",
      ]);
    },
  );
  await check("unknown slug", () => unavailable("/catalogue/never-published"));
  await check("invalid and reserved slugs", async () => {
    for (const slug of ["Alder-Clay", "admin", "a--b", "%61lder-clay"])
      await unavailable("/catalogue/" + slug);
  });
  for (const status of ["SETUP", "SUSPENDED", "ARCHIVED"])
    await check(
      status + " lifecycle despite publication and entitlement",
      async () => {
        const set = (value) =>
          change(
            "update reserve.tenants set status='" +
              value +
              "' where id='" +
              f.target +
              "'",
          );
        set(status);
        publish();
        await unavailable();
        set("ACTIVE");
        publish();
      },
    );
  await check("active but unpublished", async () => {
    sql(
      "delete from reserve_sample.publication where tenant_id='" +
        f.target +
        "'",
    );
    await unavailable();
    publish();
  });
  withdrawDecision(f.target);
  await check("missing publish grant", () => unavailable());
  decision(foreign.target);
  await check("grant for another business cannot publish this business", () => unavailable(wheel()));
  for (const [label, fields] of [
    ["expired", {expires_at:"2020-01-02Z"}],
    ["revoked", {revoked_at:"2020-02-01Z"}],
    ["future", {valid_from:"2098-01-01Z"}],
  ]) await check(label + " Account entitlement", async () => {
    decision(f.target, fields);
    await unavailable();
    await unavailable(wheel());
  });
  withdrawDecision(f.target);
  for (const [label, fields, constraint] of [
    ["unknown basis", {basis:"unknown"}, /check constraint/i],
    ["malformed start", {valid_from:null}, /not-null constraint/i],
  ]) await check(label + " rejected by Account storage", async () => {
    assert.throws(() => decision(f.target,fields), constraint);
    await unavailable();
  });
  // Exercise the exact reader predicate with malformed output that the installed
  // Account adapter cannot emit. The HTTP path above consumes its real decisions.
  for (const [label, business, product, capability, basis, start] of [
    ["wrong business",foreign.target,"reserve","publish","free_pilot","now()"],
    ["wrong product",f.target,"performance","publish","free_pilot","now()"],
    ["wrong capability",f.target,"reserve","manage","free_pilot","now()"],
    ["unknown basis",f.target,"reserve","publish","unknown","now()"],
    ["missing start",f.target,"reserve","publish","subscription","null"],
  ]) await check(label + " rejected by publication reader", () =>
    assert.equal(sql(`select reserve_sample.qualifies_for_publication('${f.target}','${business}','${product}',
      '${capability}','${basis}',${start},now()+interval '1 hour',null,now())`),'f'));
  decision(f.target, { basis: "subscription" });
  await check("current paid subscription", () => read());
  decision(f.target);
  await check("Account adapter unavailable after successful read", async () => {
    await read();
    sql(
      "revoke execute on function reserve_internal.account_publish_entitlement(uuid) from reserve_sample_catalogue_reader",
    );
    try {
      await unavailable();
    } finally {
      sql(
        "grant execute on function reserve_internal.account_publish_entitlement(uuid) to reserve_sample_catalogue_reader",
      );
    }
  });
  await check("out-of-date publication revision", async () => {
    sql(
      "update reserve_sample.publication set profile_revision=profile_revision+1 where tenant_id='" +
        f.target +
        "'",
    );
    await unavailable();
    publish();
  });
  await check("malformed projected profile is unavailable", async () => {
    const zone = (v) =>
      update("tenant_business_settings", "true", "timezone='" + v + "'");
    await modified(zone("Mars/Olympus"), zone("Africa/Johannesburg"), () =>
      unavailable(),
    );
  });
  for (const [label, fields] of [
    ["Service", { service: foreign.wheel }],
    ["Location", { service: f.wheel, location: foreign.river }],
    ["Staff", { ...atRiver(), staff: foreign.mara }],
  ])
    await check("foreign " + label, () => unavailable(path(fields)));
  for (const [label, deny, restore] of [
    ["inactive", "status='INACTIVE'", "status='ACTIVE'"],
    ["hidden", "public_visible=false", "public_visible=true"],
    ["admin only", "online_bookable=false", "online_bookable=true"],
  ])
    await check(label + " service", async () => {
      await modified(
        update("services", id(f.wheel), deny),
        update("services", id(f.wheel), restore),
        async () => {
          assert(!(await read()).services.some((s) => s.id === f.wheel));
          await unavailable(wheel());
        },
      );
    });
  await check("disabled service-location edge", async () => {
    const edge = (v) =>
      link(
        "SERVICE_LOCATION",
        { service_id: f.wheel, location_id: f.river },
        "enabled=" + v,
      );
    await modified(edge(false), edge(true), async () => {
      assert.deepEqual((await read(wheel())).locations, []);
      await unavailable(path(atRiver()));
    });
  });
  for (const [table, record, column, denied, restored, route] of [
    [
      "locations",
      f.river,
      "public_visible",
      "false",
      "true",
      () => path(atRiver()),
    ],
    [
      "locations",
      f.river,
      "status",
      "'INACTIVE'",
      "'ACTIVE'",
      () => path(atRiver()),
    ],
    [
      "staff_members",
      f.mara,
      "online_bookable",
      "false",
      "true",
      () => path({ ...atRiver(), staff: f.mara }),
    ],
    [
      "staff_members",
      f.mara,
      "status",
      "'INACTIVE'",
      "'ACTIVE'",
      () => path({ ...atRiver(), staff: f.mara }),
    ],
    [
      "staff_members",
      f.mara,
      "public_display_name",
      "null",
      "'Mara Ellis'",
      () => path({ ...atRiver(), staff: f.mara }),
    ],
  ])
    await check(table + " " + column + " is enforced", async () => {
      const set = (v) => update(table, id(record), column + "=" + v);
      await modified(set(denied), set(restored), () => unavailable(route()));
    });
  await check("zero eligible locations", async () => {
    const dto = await read(path({ service: f.consult }));
    assert.deepEqual(dto.locations, []);
    assert(!dto.selection.location);
  });
  await check("one location carries canonical identity", async () => {
    const dto = await read(wheel());
    assert.equal(dto.locations.length, 1);
    assert.equal(dto.selection.location, f.river);
  });
  await check(
    "multiple locations require selection including virtual delivery",
    async () => {
      const dto = await read(path({ service: f.hand }));
      assert.deepEqual(
        dto.locations.map((l) => l.kind),
        ["PHYSICAL", "VIRTUAL"],
      );
      assert(!dto.selection.location);
      assert(!dto.staff);
    },
  );
  await check("hidden staff ineligible for named selection", async () => {
    assert.deepEqual(
      (await read(wheel())).staff.map((p) => p.name),
      ["Mara Ellis"],
    );
    await unavailable(path({ ...atRiver(), staff: f.hidden }));
  });
  await check(
    "hidden-only No Preference without candidate details or counts",
    async () => {
      const edge = (v) =>
        link(
          "STAFF_SERVICE",
          { service_id: f.wheel, staff_id: f.mara },
          "online_bookable_override=" + v,
        );
      await modified(edge(false), edge("null"), async () => {
        const dto = await read(path({ ...atRiver(), mode: "NO_PREFERENCE" }));
        assert.deepEqual(dto.staff, []);
        assert.equal(dto.noPreference, true);
        assert.deepEqual(dto.selection, {
          ...atRiver(),
          mode: "NO_PREFERENCE",
        });
        assert.deepEqual(Object.keys(dto).sort(), [
          "business",
          "locations",
          "noPreference",
          "selection",
          "services",
          "staff",
          "version",
        ]);
        assert(!JSON.stringify(dto).includes(f.hidden));
        await unavailable(path({ ...atRiver(), staff: f.mara }));
      });
    },
  );
  await check("staff-location exclusion", async () => {
    const edge = (v) =>
      link(
        "STAFF_LOCATION",
        { staff_id: f.mara, location_id: f.river },
        "enabled=" + v,
      );
    await modified(edge(false), edge(true), () =>
      unavailable(path({ ...atRiver(), staff: f.mara })),
    );
  });
  await check(
    "No Preference unavailable with no participating candidates",
    async () => {
      const set = (v) =>
        update(
          "staff_members",
          "id in ('" + f.mara + "','" + f.hidden + "')",
          "no_preference_eligible=" + v,
        );
      await modified(set(false), set(true), async () => {
        assert.equal((await read(wheel())).noPreference, false);
        await unavailable(path({ ...atRiver(), mode: "NO_PREFERENCE" }));
        assert.equal(
          (await read(path({ ...atRiver(), staff: f.mara }))).selection.staff,
          f.mara,
        );
      });
    },
  );
  await check("private prices and variable terms", async () => {
    const dto = await read(),
      [fixed, variable, hidden] = dto.services;
    assert.deepEqual(fixed.price, {
      minor: 45000,
      currency: "ZAR",
      display: "AMOUNT",
    });
    assert.equal(fixed.minutes, 60);
    assert.deepEqual(variable.price, { display: "ON_REQUEST" });
    assert(!("minutes" in variable));
    assert(!("price" in hidden));
    for (const n of ["87654", "29000", "32000"])
      assert(
        !JSON.stringify(dto).includes(n + '"') &&
          !JSON.stringify(dto).includes(":" + n),
      );
  });
  await check(
    "theme, private profile, credentials and audit fields excluded",
    async () => {
      const dto = await read(wheel());
      for (const marker of [
        f.target,
        f.hidden,
        "Private",
        "Hidden staff",
        "biography marker",
        "membership",
        "access_token",
        "audit",
        "theme_revision",
        "storage_path",
      ])
        assert(!JSON.stringify(dto).includes(marker));
      assert.deepEqual(Object.keys(dto.staff[0]).sort(), ["bio", "id", "name"]);
      assert.equal(
        sql(
          "select has_table_privilege('reserve_sample_catalogue_reader','reserve_internal.theme_revisions','select')",
        ),
        "f",
      );
    },
  );
  await check(
    "withdrawal invalidates previously valid deep links after republication",
    async () => {
      const old = path({ ...atRiver(), staff: f.mara });
      await read(old);
      change(update("services", id(f.hand), "sort_order=sort_order"));
      await unavailable(old);
      publish();
      await unavailable(old);
      await read(wheel());
    },
  );
  await check("malformed, oversized and ambiguous inputs", async () => {
    for (const query of [
      "service=x",
      "staff=" + f.mara,
      "version=" + version + "&version=" + version,
      "mode=ALL",
      "publish=true",
      "service=" + f.wheel,
    ])
      await unavailable(root + "?" + query);
    await unavailable(root + "?" + "a".repeat(512), 414);
    assert.equal((await get(root, { method: "POST" })).status, 400);
  });
  await check(
    "bounded catalogue rejects overflow without partial results",
    async () => {
      sql(
        "insert into reserve_internal.locations(tenant_id,name,kind,revision) select '" +
          f.target +
          "','Cap fixture '||i,'PHYSICAL',1 from generate_series(1,63) i",
      );
      publish();
      await unavailable();
      sql(
        "delete from reserve_internal.locations where tenant_id='" +
          f.target +
          "' and name like 'Cap fixture %'",
      );
      publish();
    },
  );
  await check(
    "anonymous private-table, raw tenant and audit reads denied",
    async () => {
      for (const [schema, table] of [
        ["reserve_internal", "theme_revisions"],
        ["reserve_internal", "staff_members"],
        ["reserve_sample", "publication"],
        ["reserve", "tenants"],
      ]) {
        const response = await request("/rest/v1/" + table + "?limit=1", {
          headers: { "Accept-Profile": schema },
        });
        assert(
          [401, 403, 404, 406].includes(response.status),
          schema + "." + table + " " + response.status,
        );
        assert.equal(
          sql(
            "select has_table_privilege('anon','" +
              schema +
              "." +
              table +
              "','select')",
          ),
          "f",
        );
      }
    },
  );
  await check(
    "administrative and Appointment mutations lack anonymous execution",
    async () => {
      const grants = sql(
        "select proname||':'||has_function_privilege('anon',p.oid,'execute') from pg_proc p where pronamespace='public'::regnamespace and proname like 'reserve_%'",
      );
      for (const name of [
        "reserve_create_operator_appointment",
        "reserve_cancel_operator_appointment",
        "reserve_save_tenant_service",
      ])
        assert(grants.includes(name + ":false"));
      assert.deepEqual(
        grants.split("\n").filter((s) => s.endsWith(":true")),
        ["reserve_sample_catalogue:true"],
      );
      const response = await request(
        "/rest/v1/rpc/reserve_cancel_operator_appointment",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            target: f.target,
            booking: f.wheel,
            expected: 1,
            request_key: f.mara,
            reason: "fixture",
          }),
        },
      );
      assert([401, 403, 404].includes(response.status));
    },
  );
  for (const [name, route] of [
    ["services", root],
    ["multiple locations", path({ service: f.hand })],
    ["automatic location and staff", wheel()],
    ["no preference", path({ ...atRiver(), mode: "NO_PREFERENCE" })],
  ]) {
    const samples = [];
    let bytes;
    for (let i = 0; i < 35; i++) {
      const start = performance.now();
      const dto = await read(route);
      if (i >= 5) samples.push(performance.now() - start);
      bytes = Buffer.byteLength(JSON.stringify(dto));
    }
    samples.sort((a, b) => a - b);
    console.log(
      "catalogue benchmark",
      JSON.stringify({
        name,
        n: samples.length,
        median_ms: +samples[14].toFixed(1),
        p95_ms: +samples[28].toFixed(1),
        bytes,
      }),
    );
  }
  console.log("Published catalogue acceptance groups passed:", cases.length);
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
const configured = await availabilityAcceptance(f, foreign);
const { installFormReader, seedForm } = await import("./form-fixture.mjs");
installFormReader();
const ids = seedForm(configured);
await (
  await import("./proposal-acceptance.mjs")
).proposalAcceptance(configured, foreign, ids);
if (process.argv.includes("--edge")) {
  await (await import("./browser.mjs")).browserAcceptance(configured);
  await (
    await import("./proposal-browser.mjs")
  ).proposalBrowser(configured, ids);
}
const { installCommit } = await import("./commit-fixture.mjs");
installCommit();
await (
  await import("./commit-acceptance.mjs")
).commitAcceptance(configured, foreign, ids,process.argv.includes("--workspace-completion"),process.argv.includes("--workspace-no-show"),process.argv.includes("--workspace-reschedule"));
for (const business of [f, foreign]) withdrawClient(business.client);
try {
  assert.equal(sql("select count(*) from reserve_internal.oauth_clients"), "0");
  const response = await rpc(f.token, "read_tenant_business_settings", { target: f.target });
  assert.deepEqual(await response.json(), { error: "unauthorized" });
  await (await import("./commit-http.mjs")).commitHttp(configured, ids);
  const actors = sql(`select count(*) from reserve_internal.appointments a
    join reserve_internal.appointment_history h on h.appointment_id=a.id and h.revision=1
    join reserve_internal.public_booking_principals p on p.tenant_id=a.tenant_id and p.id=a.origin_principal_id
    where a.tenant_id='${f.target}' and a.booking_source='PUBLIC_BOOKING'
      and a.actor_user_id is null and h.actor_user_id is null and h.actor_principal_id=p.id
      and p.active_transaction is null`);
  assert.ok(Number(actors) >= 2);
  console.log("PASS customer booking and recovery with empty operator registry");
} finally {
  for (const business of [f, foreign]) approveClient(business.client);
}
if(process.argv.includes("--appointment-detail")){
  const hasNoShow=sql("select to_regprocedure('public.reserve_mark_no_show(uuid,uuid,integer,uuid,boolean)') is not null")==="t";
  for(const status of process.argv.includes("--workspace-no-show")?["SCHEDULED","NO_SHOW"]:["SCHEDULED"]){
    const booking=sql(`select a.id from reserve_internal.appointments a join reserve_internal.public_booking_receipts r on (r.tenant_id,r.appointment_id)=(a.tenant_id,a.id) where a.tenant_id='${f.target}' and a.status='${status}' order by a.id limit 1`);
    assert.ok(booking);
    const detail=await (await rpc(f.token,"appointment_detail",{target:f.target,booking})).json();
    assert.equal(detail.source,"PUBLIC_BOOKING");
    assert.equal(detail.status,status);
    assert.ok(detail.history.some(h=>h.actions.includes("created")));
    const primary=sql(`select p.given_name from reserve_internal.customer_profiles p join reserve_internal.booking_participants b on (b.tenant_id,b.customer_id)=(p.tenant_id,p.customer_id) where b.tenant_id='${f.target}' and b.appointment_id='${booking}'`);
    assert.equal(detail.participant,primary);
    const fields="reference revision timezone start end service practitioner location duration before after status confirmation source participant history more".split(" ");
    if(hasNoShow && status==="SCHEDULED") fields.push("noShowEligible","noShowGrace");
    assert.deepEqual(Object.keys(detail).sort(),fields.sort());
  }
  console.log("PASS authenticated detail for canonical public booking, primary participant and minimum event projection");
}
if(process.argv.includes("--workspace-confirmation")){
  const [booking,rev,state]=sql(`select a.id,a.revision,a.confirmation from reserve_internal.appointments a
    join reserve_internal.public_booking_receipts r on (r.tenant_id,r.appointment_id)=(a.tenant_id,a.id)
    where a.tenant_id='${f.target}' and a.status='SCHEDULED' order by a.id limit 1`).split("|");
  assert.ok(booking);let expected=Number(rev);
  const key=()=>sql("select gen_random_uuid()");
  if(state!=="PENDING"){
    const setup=await rpc(f.token,"confirm_operator_appointment",{target:f.target,booking,expected,request_key:key(),new_confirmation:"PENDING"});
    assert.ok(setup.ok);expected++;
  }
  const decision={target:f.target,booking,expected,request_key:key()};
  const result=await rpc(f.token,"confirm_pending_appointment",{...decision,receipt_only:false});assert.ok(result.ok,await result.clone().text());
  assert.deepEqual(await (await rpc(f.token,"confirm_pending_appointment",{...decision,receipt_only:true})).json(),await result.json());
  assert.equal(sql(`select booking_source,action_source,status,confirmation,origin_principal_id is not null from reserve_internal.appointments where id='${booking}'`),"PUBLIC_BOOKING|ADMIN|SCHEDULED|CONFIRMED|t");
  console.log("PASS workspace confirmation and historical receipt for a committed public M5 booking");
  if (process.argv.includes("--workspace-check-in")) {
    const arrival = { target: f.target, booking, expected: expected + 1, request_key: key() };
    const checked = await rpc(f.token, "check_in_appointment", { ...arrival, receipt_only: false });
    assert.deepEqual(await checked.json(), { appointment_id: booking, revision: expected + 2, operation: "status_changed" });
    const current = await (await rpc(f.token, "appointment_detail", { target: f.target, booking })).json();
    assert.deepEqual([current.status,current.confirmation,current.source,current.revision],["CHECKED_IN","CONFIRMED","PUBLIC_BOOKING",expected+2]);
    const historical = await rpc(f.token, "confirm_pending_appointment", { ...decision,receipt_only:true });
    assert.equal((await historical.json()).revision, expected+1);
    console.log("PASS operator check-in of committed M5 public booking preserves confirmation and original receipt");
    if (process.argv.includes("--workspace-start-service")) {
      const start = {target:f.target,booking,expected:expected+2,request_key:key()};
      const result = await rpc(f.token,"start_service_appointment",{...start,receipt_only:false});
      assert.deepEqual(await result.json(),{appointment_id:booking,operation:"status_changed",revision:expected+3,target_status:"IN_PROGRESS"});
      const fresh = await (await rpc(f.token,"appointment_detail",{target:f.target,booking})).json();
      assert.deepEqual([fresh.status,fresh.source,fresh.confirmation,fresh.start,fresh.end,fresh.participant],["IN_PROGRESS","PUBLIC_BOOKING",current.confirmation,current.start,current.end,current.participant]);
      for(const receipt_only of [true,false]){
        const prior=await rpc(f.token,"check_in_appointment",{...arrival,receipt_only});
        assert.equal((await prior.json()).revision,expected+2);
      }
      console.log("PASS public-origin Start service and historical check-in lookup and retry");
    }
  }
}
await (await import("./commit-lifecycle-http.mjs")).submissionLifecycle(configured, ids);
if (process.argv.includes("--edge"))
  await (await import("./commit-browser.mjs")).commitBrowser(configured, ids);
await (await import("./journey-acceptance.mjs")).journeyAcceptance(configured, ids);
await measureDays(configured);
