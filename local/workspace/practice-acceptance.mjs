import process from "node:process";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import console from "node:console";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import {
  registerClient,
  approveClient,
  withdrawClient,
  authorize,
  newUser,
  rpc,
  ok,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";

const targeted=process.argv.includes("--targeted");
const operational=process.argv.includes("--operational");
const client = await registerClient();
approveClient(client);
async function user() {
  const account = await newUser();
  return { ...account, access: await authorize(client, account.token) };
}
const [owner, first, second, assigned, foreign] = await Promise.all(
  Array.from({ length: 5 }, () => user()),
);
const call = (u, name, args) => rpc(u.access, name, args).then(ok);
async function bootstrap(u) {
  const { tenant_id } = await call(u, "bootstrap_setup_tenant", {
    request_key: randomUUID(),
  });
  // Platform bootstrap only: approval of this synthetic business for private operation.
  // The manager configures every catalogue, staff, schedule and dependency record.
  sql(
    "begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='" +
      uuid(tenant_id) +
      "';commit",
  );
  return tenant_id;
}
const target = await bootstrap(owner),
  other = await bootstrap(foreign);
const manage = (n, args) => call(owner, n, { target, ...args });
await manage("save_tenant_business_settings", {
  expected_revision: 0,
  display_name: "Daylight Optometry",
  timezone: "Africa/Johannesburg",
  default_locale: "en-ZA",
  default_currency: "ZAR",
  staff_member_singular: "Practitioner",
  staff_member_plural: "Practitioners",
});
const team = (action, extra = {}) => ({
  target,
  action,
  member: null,
  email: null,
  role_code: null,
  code: null,
  request_key: null,
  ...extra,
});
for (const [account, role] of [
  [first, "reception"],
  [second, "reception"],
  [assigned, "staff"],
]) {
  const code = randomBytes(32).toString("hex");
  const args = team("invite", {
    email: account.credentials.email,
    role_code: role,
    code,
    request_key: randomUUID(),
  });
  const invitation = await manage("practice_team", args);
  assert.deepEqual(await manage("practice_team", args), invitation);
  assert.equal(
    (await rpc(foreign.access, "practice_team", team("accept", { code }))).ok,
    false,
  );
  assert.equal(
    (await call(account, "practice_team", team("accept", { code }))).tenant_id,
    target,
  );
  assert.equal(
    (await call(account, "practice_team", team("accept", { code }))).tenant_id,
    target,
  );
}
const admission = {
  target,
  expected: 0,
  request_key: randomUUID(),
  proposal: { mode: "STAFF_ONLY", suspended: true },
};
const offer = await manage("admission_decision", {
  ...admission,
  action: "review",
  review: null,
});
await manage("admission_decision", {
  ...admission,
  action: "commit",
  review: offer.review,
});
assert.equal(
  (await manage("admission_configuration", { after_service: null })).business
    .suspended,
  true,
);
const directory = await manage("practice_team", team("list"));
assert.equal(directory.members.length, 4);
assert.equal(
  (await rpc(first.access, "practice_team", team("list"))).ok,
  false,
);
const common = { status: "ACTIVE", public_visible: false, sort_order: 0 };
const { location_id: location } = await manage("save_tenant_location", {
  location: null,
  expected: 0,
  attributes: {
    ...common,
    name: "Main practice",
    kind: "PHYSICAL",
    description: null,
    timezone_override: null,
  },
});
const services = [],
  staff = [];
const link = (kind, staff_id, service_id, location_id) =>
  manage("save_tenant_eligibility", {
    link: null,
    expected: 0,
    attributes: {
      kind,
      staff_id,
      service_id,
      location_id,
      enabled: true,
      online_bookable_override: kind === "STAFF_SERVICE" ? false : null,
      duration_override_minutes: null,
      buffer_before_override_minutes: null,
      buffer_after_override_minutes: null,
      price_override_minor_units: null,
    },
  });
for (const [i, name] of ["Eye examination", "Frame fitting"].entries()) {
  const { service_id } = await manage("save_tenant_service", {
    service: null,
    expected: 0,
    attributes: {
      ...common,
      name,
      description: null,
      category: null,
      duration_minutes: i ? 15 : 30,
      price_minor_units: 25000,
      currency_override: null,
      price_display: "AMOUNT",
      buffer_before_minutes: i ? 5 : 0,
      buffer_after_minutes: i ? 5 : 0,
      min_notice_minutes: null,
      max_advance_days: null,
      online_bookable: false,
    },
  });
  services.push(service_id);
  await link("SERVICE_LOCATION", null, service_id, location);
}
for (const name of ["Dr Linden", "Dr Reed"]) {
  const { staff_id } = await manage("save_tenant_staff", {
    staff: null,
    expected: 0,
    attributes: {
      ...common,
      name,
      public_display_name: null,
      biography: null,
      online_bookable: false,
      no_preference_eligible: false,
    },
  });
  staff.push(staff_id);
  await link("STAFF_LOCATION", staff_id, null, location);
  for (const s of staff.length === 1 ? services : [services[0]])
    await link("STAFF_SERVICE", staff_id, s, null);
}
const week = Array.from({ length: 7 }, () => [
  { opens: 480, closes: 720 },
  { opens: 780, closes: 1020 },
]);
for (const practitioner of staff)
  await manage("save_practitioner_schedule", {
    practitioner,
    expected: 0,
    week,
  });
const defaults = await manage("read_booking_defaults", {});
await manage("save_booking_defaults", {
  expected: defaults.revision,
  notice: 0,
  horizon: 45,
});
const grace = await manage("read_no_show_grace", {});
await manage("save_no_show_grace", { expected: grace.revision, minutes: 5 });
const [practitioner] = staff,
  [service] = services;
const sources = {
  target,
  practitioner,
  site: location,
  service,
  expected: null,
  operation_id: null,
  requirements: null,
};
const requirements = {
  grid: 15,
  external: false,
  hours: false,
  capacity: false,
  resources: false,
  attendance: true,
};
for (const p of staff)
  for (const s of p === staff[0] ? services : [service]) {
    const subject = { ...sources, practitioner: p, service: s };
    const state = await manage("practice_sources", subject);
    const cmd = {
      ...subject,
      expected: state.revision,
      operation_id: randomUUID(),
      requirements,
    };
    const receipt = await manage("practice_sources", cmd);
    assert.deepEqual(await manage("practice_sources", cmd), receipt);
    assert.equal(
      (
        await rpc(owner.access, "practice_sources", {
          ...cmd,
          operation_id: randomUUID(),
        })
      ).status,
      409,
    );
  }
for (const [u, t] of [
  [first, target],
  [assigned, target],
  [foreign, target],
  [owner, other],
])
  assert.equal(
    (await rpc(u.access, "practice_sources", { ...sources, target: t })).ok,
    false,
  );
// Same expected revision, two distinct operation keys. Exactly one history row wins.
const beforeRace = await manage("practice_sources", sources);
const edits = [randomUUID(), randomUUID()].map((operation_id) => ({
  ...sources,
  expected: beforeRace.revision,
  operation_id,
  requirements,
}));
const race = await Promise.all(
  edits.map((input) => rpc(owner.access, "practice_sources", input)),
);
assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
assert.equal(
  (await manage("practice_sources", sources)).revision,
  beforeRace.revision + 1,
);
assert.equal(
  sql(
    "select count(*) from reserve_internal.practice_configuration_changes where tenant_id='" +
      target +
      "' and revision=" +
      (beforeRace.revision + 1),
  ),
  "1",
);
const pair = { target, staff: practitioner, member_user: assigned.id };
const { creation_key } = await manage("prepare_staff_link", {
  ...pair,
  decision_key: randomUUID(),
});
await manage("establish_staff_link", { ...pair, creation_key });
const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
const projection = await manage("read_service_day", {
  service,
  practitioner,
  location,
  on_date: date,
  mode: "NAMED",
});
assert.equal(projection.eligible, false);
const choices = await call(first, "creation_choices", {
  target,
  service: null,
  location: null,
  after_id: null,
});
assert.ok(choices.some((x) => x.id === service));
const customers = [];
for (const [given, email] of [
  ["Alex", "family@example.invalid"],
  ["Sam", "family@example.invalid"],
  ["Max", "max@example.invalid"],
]) {
  const profile = {
      given_name: given,
      surname: "Lake",
      email,
      telephone: null,
    },
    request_key = randomUUID();
  const r = await call(first, "review_registration", {
    target,
    request_key,
    profile,
    after_id: null,
  });
  const args = { target, request_key, profile, review: r.review };
  const receipt = await call(first, "register_customer", args);
  assert.deepEqual(await call(first, "register_customer", args), receipt);
  customers.push(receipt.customer_id);
}
assert.equal(new Set(customers).size, 3);
const ids = { target, service, location, practitioner, customer: customers[0] };
const day = await call(first, "creation_day", { ...ids, on_date: date });
assert.ok(day.starts.length >= 10);
for (const account of [assigned, foreign]) {
  const denied = await rpc(account.access, "creation_review", {
    ...ids,
    start_ms: day.starts[0],
  });
  assert.equal(
    denied.status,
    403,
    "Operator creation requires current tenant authority",
  );
}
const originalCount = Number(
  sql(
    "select count(*) from reserve_internal.appointments where tenant_id='" +
      target +
      "'",
  ),
);
async function command(u, p, start_ms) {
  const args = { ...ids, practitioner: p, start_ms };
  const review = await call(u, "creation_review", args);
  return {
    ...args,
    review: review.review,
    request_key: randomUUID(),
    receipt_only: false,
  };
}
const timings = [],
  recoveries = [];
function summarize(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return {
    samples: sorted.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    max: sorted.at(-1),
    over_5000: sorted.filter((x) => x > 5000).length,
  };
}
// EXPLAIN uses the same admitted local operator claims and database role.
// This diagnostic measures the read itself, excluding Worker, HTTP and rendering.
const claims = JSON.stringify(
  JSON.parse(Buffer.from(first.access.split(".")[1], "base64url")),
).replaceAll("'", "''");
const explain =
  "begin read only;set local role authenticated;set local request.jwt.claims='" +
  claims +
  "';explain(analyze,format json,timing off) select public.reserve_creation_day('" +
  target +
  "','" +
  customers[0] +
  "','" +
  service +
  "','" +
  location +
  "','" +
  practitioner +
  "','" +
  date +
  "');rollback;";
const diagnostic = [];
for (let i = 0; i < (targeted?2:7); i++) {
  const measured = JSON.parse(sql(explain))[0]["Execution Time"];
  if (i) diagnostic.push(measured);
}
console.log(
  "PostgreSQL named-day execution milliseconds, one warmup",
  JSON.stringify(summarize(diagnostic)),
);
let historical;

async function commit(u, cmd) {
  const start = performance.now();
  let retries = 0,
    timeouts = 0;
  for (;;) {
    const res = await rpc(u.access, "commit_creation", cmd);
    const data = await res.json();
    if (res.status === 503 && !cmd.receipt_only && retries < 2) {
      timeouts++;
      retries++;
      const probe = await rpc(u.access, "commit_creation", {
        ...cmd,
        receipt_only: true,
      });
      const receipt = await probe.json();
      if (probe.ok && receipt.appointment_id)
        return {
          status: 200,
          data: receipt,
          ms: Math.round(performance.now() - start),
          retries,
          timeouts,
        };
      if (!(probe.ok && receipt.recorded === false))
        return {
          status: probe.status,
          data: receipt,
          ms: Math.round(performance.now() - start),
          retries,
          timeouts,
        };
      await delay(u === first ? 100 : 650);
      continue;
    }
    if (["40001", "40P01"].includes(data.code) && retries < 2) {
      retries++;
      continue;
    }
    return {
      status: res.status,
      data,
      ms: Math.round(performance.now() - start),
      retries,
      timeouts,
    };
  }
}
let booked = 0;
for (const competing of [false, true]) {
  const sample = [];
  for (let i = 0; i < (targeted?1:5); i++) {
    const at = day.starts[i * 2 + (competing ? 1 : 0)];
    // Different dates keep independent and scarce workloads disjoint.
    const absolute = competing ? at + 86400000 : at;
    const commands = await Promise.all([
      command(first, practitioner, absolute),
      command(second, competing ? practitioner : staff[1], absolute),
    ]);
    const results = await Promise.all([
      commit(first, commands[0]),
      commit(second, commands[1]),
    ]);
    const wins = results.filter((x) => x.status === 200);
    assert.equal(wins.length, competing ? 1 : 2, JSON.stringify(results));
    booked += wins.length;
    const j = results.indexOf(wins[0]);
    const recovered = await commit([first, second][j], {
      ...commands[j],
      receipt_only: true,
    });
    assert.deepEqual(recovered.data, wins[0].data);
    if (!historical)
      historical = {
        user: [first, second][j],
        cmd: commands[j],
        data: wins[0].data,
      };
    if (i > 0 || targeted) recoveries.push(recovered.ms);
    if (i > 0 || targeted) sample.push(...results);
  }
  const ns = sample.map((x) => x.ms).sort((a, b) => a - b);
  timings.push({
    scenario: competing ? "same slot" : "independent practitioners",
    warmup_batches: 1,
    samples: ns.length,
    p50: ns[Math.ceil(ns.length * 0.5) - 1],
    p95: ns[Math.ceil(ns.length * 0.95) - 1],
    max: ns.at(-1),
    retries: sample.reduce((n, x) => n + x.retries, 0),
    transient_503: sample.reduce((n, x) => n + x.timeouts, 0),
    over_5000: ns.filter((t) => t > 5000).length,
  });
}
assert.equal(
  Number(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        target +
        "'",
    ),
  ),
  originalCount + booked,
);
if(process.argv.includes("--desk-load")){
  const {loadDesk}=await import("./desk-load.mjs");
  booked+=await loadDesk({users:[first,second],staff,starts:day.starts,command,commit});
}
const exclusion = {
  entry: randomUUID(),
  practitioner: null,
  location,
  on_date: date,
  expected: 0,
  cancel: false,
  opens: null,
  closes: null,
};
await manage("save_dated_exception", exclusion);
assert.deepEqual(
  (await call(first, "creation_day", { ...ids, on_date: date })).starts,
  [],
);
assert.equal(
  Number(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        target +
        "'",
    ),
  ),
  originalCount + booked,
);
const reviewArgs = {target,after_start:null,after_id:null,followups:false};
let followup;
if (operational) {
  const visited=new Set(); let cursor=null, candidate;
  do {
    const page=await call(first,"review_impacts",{...reviewArgs,after_start:cursor?.start??null,after_id:cursor?.id??null});
    for(const item of page.items){
      assert.ok(!visited.has(item.id));visited.add(item.id);
      if(item.id===historical.data.appointment_id)candidate=item;
    }
    cursor=page.next;
  } while(cursor);
  assert.equal(candidate?.reason,"absence_or_closure");
  for(const u of [foreign,assigned])assert.equal((await rpc(u.access,"review_impacts",reviewArgs)).status,403);
  followup={target,visit:candidate.id,expected:0,basis:candidate.basis,disposition:"contacted",operation:randomUUID()};
  const commands=[followup,{...followup,operation:randomUUID(),disposition:"awaiting_reply"}];
  const users=[first,second];
  const outcomes=await Promise.all(commands.map((cmd,i)=>rpc(users[i].access,"record_followup",cmd)));
  assert.equal(outcomes.filter(x=>x.ok).length,1);
  const winner=outcomes.findIndex(x=>x.ok);
  assert.deepEqual(await call(users[winner],"record_followup",commands[winner]),{version:1});
  assert.equal((await call(first,"review_impacts",{...reviewArgs,followups:true})).items[0].disposition,commands[winner].disposition);
}
await manage("save_dated_exception", {
  ...exclusion,
  expected: 1,
  cancel: true,
});
if (operational) {
  const tracked=await call(first,"review_impacts",{...reviewArgs,followups:true});
  assert.equal(tracked.items.find(x=>x.id===followup.visit)?.reason,"resolved");
}
if (operational) {
  const buffered={...ids,service:services[1]};
  const day2=new Date(day.starts[0]+4*86400000).toISOString().slice(0,10);
  const options=await call(first,"creation_day",{...buffered,on_date:day2});
  const slot=options.starts[2];
  assert.ok(Number.isSafeInteger(slot));
  const reviewed=await call(first,"creation_review",{...buffered,start_ms:slot});
  const entry=await commit(first,{...buffered,start_ms:slot,review:reviewed.review,request_key:randomUUID(),receipt_only:false});
  assert.equal(entry.status,200);booked++;
  const wall=new Date(slot+2*3600000);
  const minute=wall.getUTCHours()*60+wall.getUTCMinutes();
  const pre={...exclusion,entry:randomUUID(),location:null,practitioner,on_date:day2,opens:minute-5,closes:minute};
  await manage("save_dated_exception",pre);
  const loc={...pre,entry:randomUUID(),location,practitioner:null};
  await manage("save_dated_exception",loc);
  async function findBuffered(){
    let cursor=null;
    do{
      const batch=await call(first,"review_impacts",{...reviewArgs,after_start:cursor?.start??null,after_id:cursor?.id??null});
      const row=batch.items.find(x=>x.id===entry.data.appointment_id);
      if(row)return row;
      cursor=batch.next;
    }while(cursor);
  }
  assert.equal((await findBuffered())?.reason,"absence_or_closure");
  await manage("save_dated_exception",{...pre,cancel:true,expected:1});
  assert.equal((await findBuffered())?.reason,"absence_or_closure");
  await manage("save_dated_exception",{...loc,cancel:true,expected:1});
  assert.equal(await findBuffered(),undefined);
}
const outstanding = await command(
  first,
  practitioner,
  day.starts[0] + 3 * 86400000,
);
for (const source of ["external", "hours", "capacity", "resources"]) {
  const config = await manage("practice_sources", sources);
  await manage("practice_sources", {
    ...sources,
    expected: config.revision,
    operation_id: randomUUID(),
    requirements: { ...requirements, [source]: true },
  });
  const blocked = await rpc(first.access, "creation_day", {
    ...ids,
    on_date: date,
  });
  assert.equal(blocked.status, 409, source);
  assert.equal(
    (await blocked.json()).message,
    "required_source_unavailable",
    source,
  );
  const stale = await rpc(first.access, "commit_creation", outstanding);
  assert.equal(stale.status, 409, source);
}
assert.equal(
  Number(
    sql(
      "select count(*) from reserve_internal.appointments where tenant_id='" +
        target +
        "'",
    ),
  ),
  originalCount + booked,
);
const receipt = await commit(historical.user, {
  ...historical.cmd,
  receipt_only: true,
});
assert.deepEqual(receipt.data, historical.data);
console.log(
  "Original receipt Auth/PostgREST milliseconds, one warmup per scenario",
  JSON.stringify(summarize(recoveries)),
);
const person = directory.members.find((m) => m.user === second.id);
await manage(
  "practice_team",
  team("withdraw-member", { member: person.member, request_key: randomUUID() }),
);
assert.equal(
  (
    await rpc(second.access, "creation_review", {
      ...ids,
      start_ms: day.starts[0],
    })
  ).ok,
  false,
);
assert.equal(
  (
    await rpc(assigned.access, "creation_review", {
      ...ids,
      start_ms: day.starts[0],
    })
  ).ok,
  false,
);
console.log(
  "PASS real Account invitation, two reception operators, internal selection and commitment, current withdrawal, foreign tenant, stale revision, closure preservation, required-source denial and exact receipt",
);
console.log(
  "Two-receptionist Auth/PostgREST round-trip milliseconds",
  JSON.stringify(timings),
);

if(operational){
  assert.equal((await rpc(second.access,"review_impacts",reviewArgs)).status,403);
  const invite=team("reinstate",{member:person.member,email:second.credentials.email,role_code:"staff",code:randomBytes(32).toString("hex"),request_key:randomUUID()});
  const created=await manage("practice_team",invite);
  assert.deepEqual(await manage("practice_team",invite),created);
  const acceptance=team("accept",{code:invite.code});
  assert.equal((await rpc(first.access,"practice_team",acceptance)).status,403);
  assert.equal((await call(second,"practice_team",acceptance)).tenant_id,target);
  const changed=(await manage("practice_team",team("list"))).members.find(m=>m.user===second.id);
  assert.deepEqual([changed.member,changed.status,changed.role],[person.member,"ACTIVE","staff"]);
  assert.equal((await rpc(second.access,"review_impacts",reviewArgs)).status,403);
  const applicant=await user();
  const fresh=()=>team("invite",{email:applicant.credentials.email,role_code:"reception",code:randomBytes(32).toString("hex"),request_key:randomUUID()});
  const withdrawn=fresh(), pending=await manage("practice_team",withdrawn);
  await manage("practice_team",team("withdraw-invite",{member:pending.id,request_key:randomUUID()}));
  assert.equal((await rpc(applicant.access,"practice_team",team("accept",{code:withdrawn.code}))).status,403);
  const last=fresh(), open=await manage("practice_team",last);
  const race=await Promise.all([
    rpc(applicant.access,"practice_team",team("accept",{code:last.code})),
    rpc(owner.access,"practice_team",team("withdraw-invite",{member:open.id,request_key:randomUUID()}))
  ]);
  assert.equal(race.filter(r=>r.ok).length,1);
  const members=(await manage("practice_team",team("list"))).members;
  assert.equal(members.some(m=>m.user===applicant.id&&m.status==="ACTIVE"),race[0].ok);
  assert.equal((await rpc(owner.access,"practice_team",{...fresh(),role_code:"admin"})).status,403);
  await manage("practice_team",team("withdraw-member",{member:person.member,request_key:randomUUID()}));
  const finalInvite={...invite,code:randomBytes(32).toString("hex"),request_key:randomUUID()};
  await manage("practice_team",finalInvite);
  withdrawClient(client);
  assert.equal((await rpc(second.access,"practice_team",team("accept",{code:finalInvite.code}))).status,403);
  assert.equal(sql("select status from reserve.memberships where id='"+uuid(person.member)+"'"),"REVOKED");
  console.log("PASS impact pagination, conflicting follow-ups, receipt replay, resolved closure, membership continuity and effective role correction");
}
