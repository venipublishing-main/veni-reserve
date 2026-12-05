import { configurePractice } from "./practice-fixture.mjs";
import process from "node:process";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import console from "node:console";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import {
  withdrawClient,
  rpc,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";

const targeted = process.argv.includes("--targeted");
const operational = process.argv.includes("--operational");
const {
  client,
  owner,
  first,
  second,
  assigned,
  foreign,
  target,
  call,
  user,
  manage,
  team,
  directory,
  location,
  services,
  staff,
  practitioner,
  service,
  sources,
  requirements,
  customers,
  date,
  ids,
  day,
} = await configurePractice();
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
for (let i = 0; i < (targeted ? 2 : 7); i++) {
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
  for (let i = 0; i < (targeted ? 1 : 5); i++) {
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
if (process.argv.includes("--desk-load")) {
  const { loadDesk } = await import("./desk-load.mjs");
  booked += await loadDesk({
    users: [first, second],
    staff,
    starts: day.starts,
    command,
    commit,
  });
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
const reviewArgs = {
  target,
  after_start: null,
  after_id: null,
  followups: false,
};
let followup;
if (operational) {
  const visited = new Set();
  let cursor = null,
    candidate;
  do {
    const page = await call(first, "review_impacts", {
      ...reviewArgs,
      after_start: cursor?.start ?? null,
      after_id: cursor?.id ?? null,
    });
    for (const item of page.items) {
      assert.ok(!visited.has(item.id));
      visited.add(item.id);
      if (item.id === historical.data.appointment_id) candidate = item;
    }
    cursor = page.next;
  } while (cursor);
  assert.equal(candidate?.reason, "absence_or_closure");
  for (const u of [foreign, assigned])
    assert.equal(
      (await rpc(u.access, "review_impacts", reviewArgs)).status,
      403,
    );
  followup = {
    target,
    visit: candidate.id,
    expected: 0,
    basis: candidate.basis,
    disposition: "contacted",
    operation: randomUUID(),
  };
  const commands = [
    followup,
    { ...followup, operation: randomUUID(), disposition: "awaiting_reply" },
  ];
  const users = [first, second];
  const outcomes = await Promise.all(
    commands.map((cmd, i) => rpc(users[i].access, "record_followup", cmd)),
  );
  assert.equal(outcomes.filter((x) => x.ok).length, 1);
  const winner = outcomes.findIndex((x) => x.ok);
  assert.deepEqual(
    await call(users[winner], "record_followup", commands[winner]),
    { version: 1 },
  );
  assert.equal(
    (await call(first, "review_impacts", { ...reviewArgs, followups: true }))
      .items[0].disposition,
    commands[winner].disposition,
  );
}
await manage("save_dated_exception", {
  ...exclusion,
  expected: 1,
  cancel: true,
});
if (operational) {
  const tracked = await call(first, "review_impacts", {
    ...reviewArgs,
    followups: true,
  });
  assert.equal(
    tracked.items.find((x) => x.id === followup.visit)?.reason,
    "resolved",
  );
}
if (operational) {
  const buffered = { ...ids, service: services[1] };
  const day2 = new Date(day.starts[0] + 4 * 86400000)
    .toISOString()
    .slice(0, 10);
  const options = await call(first, "creation_day", {
    ...buffered,
    on_date: day2,
  });
  const slot = options.starts[2];
  assert.ok(Number.isSafeInteger(slot));
  const reviewed = await call(first, "creation_review", {
    ...buffered,
    start_ms: slot,
  });
  const entry = await commit(first, {
    ...buffered,
    start_ms: slot,
    review: reviewed.review,
    request_key: randomUUID(),
    receipt_only: false,
  });
  assert.equal(entry.status, 200);
  booked++;
  const wall = new Date(slot + 2 * 3600000);
  const minute = wall.getUTCHours() * 60 + wall.getUTCMinutes();
  const pre = {
    ...exclusion,
    entry: randomUUID(),
    location: null,
    practitioner,
    on_date: day2,
    opens: minute - 5,
    closes: minute,
  };
  await manage("save_dated_exception", pre);
  const loc = { ...pre, entry: randomUUID(), location, practitioner: null };
  await manage("save_dated_exception", loc);
  async function findBuffered() {
    let cursor = null;
    do {
      const batch = await call(first, "review_impacts", {
        ...reviewArgs,
        after_start: cursor?.start ?? null,
        after_id: cursor?.id ?? null,
      });
      const row = batch.items.find((x) => x.id === entry.data.appointment_id);
      if (row) return row;
      cursor = batch.next;
    } while (cursor);
  }
  assert.equal((await findBuffered())?.reason, "absence_or_closure");
  await manage("save_dated_exception", {
    ...pre,
    opens: null,
    closes: null,
    cancel: true,
    expected: 1,
  });
  assert.equal((await findBuffered())?.reason, "absence_or_closure");
  await manage("save_dated_exception", {
    ...loc,
    opens: null,
    closes: null,
    cancel: true,
    expected: 1,
  });
  assert.equal(await findBuffered(), undefined);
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
if (process.argv.includes("--restore")) {
  const { restorePractice } = await import("./recovery-qualification.mjs");
  await restorePractice(async (db) => {
    // Claims originate from the genuine disposable Account flow. The restored
    // database independently verifies its own live session, consent and role.
    const c = historical.cmd;
    const verified = JSON.parse(
      Buffer.from(historical.user.access.split(".")[1], "base64url"),
    );
    await db.query("begin isolation level serializable");
    await db.query("set local role authenticated");
    await db.query("select set_config('request.jwt.claims',$1,true)", [
      JSON.stringify(verified),
    ]);
    const result = await db.query(
      "select public.reserve_commit_creation(target=>$1,customer=>$2,service=>$3,location=>$4,practitioner=>$5,start_ms=>$6,review=>$7,request_key=>$8,receipt_only=>true) receipt",
      [
        c.target,
        c.customer,
        c.service,
        c.location,
        c.practitioner,
        c.start_ms,
        c.review,
        c.request_key,
      ],
    );
    assert.deepEqual(result.rows[0].receipt, historical.data);
    await db.query("rollback");
  });
}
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

if (operational) {
  assert.equal(
    (await rpc(second.access, "review_impacts", reviewArgs)).status,
    403,
  );
  const invite = team("reinstate", {
    member: person.member,
    email: second.credentials.email,
    role_code: "staff",
    code: randomBytes(32).toString("hex"),
    request_key: randomUUID(),
  });
  const created = await manage("practice_team", invite);
  assert.deepEqual(await manage("practice_team", invite), created);
  const acceptance = team("accept", { code: invite.code });
  assert.equal(
    (await rpc(first.access, "practice_team", acceptance)).status,
    403,
  );
  assert.equal(
    (await call(second, "practice_team", acceptance)).tenant_id,
    target,
  );
  const changed = (await manage("practice_team", team("list"))).members.find(
    (m) => m.user === second.id,
  );
  assert.deepEqual(
    [changed.member, changed.status, changed.role],
    [person.member, "ACTIVE", "staff"],
  );
  assert.equal(
    (await rpc(second.access, "review_impacts", reviewArgs)).status,
    403,
  );
  const applicant = await user();
  const fresh = () =>
    team("invite", {
      email: applicant.credentials.email,
      role_code: "reception",
      code: randomBytes(32).toString("hex"),
      request_key: randomUUID(),
    });
  // Synthetic platform bootstrap of a second administrator allows a genuine
  // withdrawal between invitation issue and acceptance without removing the owner.
  const issuer = await user(),
    issuerMid = randomUUID();
  sql(
    "begin isolation level serializable;insert into reserve.users(id) values('" +
      uuid(issuer.id) +
      "') on conflict do nothing;" +
      "insert into reserve.memberships(id,tenant_id,user_id,status) values('" +
      issuerMid +
      "','" +
      target +
      "','" +
      issuer.id +
      "','ACTIVE');" +
      "insert into reserve.membership_roles(membership_id,role_id) select '" +
      issuerMid +
      "',id from reserve.roles where kind='SYSTEM' and code='admin';commit",
  );
  const obsolete = fresh();
  const obsoleteInvitation = await call(issuer, "practice_team", obsolete);
  sql(
    "begin isolation level serializable;update reserve.memberships set status='REVOKED' where id='" +
      issuerMid +
      "';commit",
  );
  assert.equal(
    (
      await rpc(
        applicant.access,
        "practice_team",
        team("accept", { code: obsolete.code }),
      )
    ).status,
    403,
  );
  await manage(
    "practice_team",
    team("withdraw-invite", {
      member: obsoleteInvitation.id,
      request_key: randomUUID(),
    }),
  );
  const withdrawn = fresh(),
    pending = await manage("practice_team", withdrawn);
  await manage(
    "practice_team",
    team("withdraw-invite", { member: pending.id, request_key: randomUUID() }),
  );
  assert.equal(
    (
      await rpc(
        applicant.access,
        "practice_team",
        team("accept", { code: withdrawn.code }),
      )
    ).status,
    403,
  );
  const last = fresh(),
    open = await manage("practice_team", last);
  const race = await Promise.all([
    rpc(applicant.access, "practice_team", team("accept", { code: last.code })),
    rpc(
      owner.access,
      "practice_team",
      team("withdraw-invite", { member: open.id, request_key: randomUUID() }),
    ),
  ]);
  assert.equal(race.filter((r) => r.ok).length, 1);
  const members = (await manage("practice_team", team("list"))).members;
  assert.equal(
    members.some((m) => m.user === applicant.id && m.status === "ACTIVE"),
    race[0].ok,
  );
  assert.equal(
    (
      await rpc(owner.access, "practice_team", {
        ...fresh(),
        role_code: "admin",
      })
    ).status,
    403,
  );
  await manage(
    "practice_team",
    team("withdraw-member", {
      member: person.member,
      request_key: randomUUID(),
    }),
  );
  const finalInvite = {
    ...invite,
    code: randomBytes(32).toString("hex"),
    request_key: randomUUID(),
  };
  await manage("practice_team", finalInvite);
  withdrawClient(client);
  assert.equal(
    (
      await rpc(
        second.access,
        "practice_team",
        team("accept", { code: finalInvite.code }),
      )
    ).status,
    403,
  );
  assert.equal(
    sql(
      "select status from reserve.memberships where id='" +
        uuid(person.member) +
        "'",
    ),
    "REVOKED",
  );
  console.log(
    "PASS impact pagination, conflicting follow-ups, receipt replay, resolved closure, membership continuity and effective role correction",
  );
}
