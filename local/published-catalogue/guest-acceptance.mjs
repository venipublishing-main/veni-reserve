import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import pg from "pg";
import {join} from "node:path";
import { Buffer } from "node:buffer";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, writeFileSync } from "node:fs";
import console from "node:console";
import process from "node:process";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";
import {
  seed,
  configureHours,
  keyFile,
  decision,
  withdrawDecision,
} from "./fixture.mjs";
import { bookingTransport, reviewedRequest } from "./public-booking.mjs";
import { dayConnection, dayReader } from "./day-reader.mjs";
import { catalogue } from "./contract.mjs";
import { connectGuestIntake } from "./commit-fixture.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { relations, snapshot } from "./form-upgrade.mjs";
import { authority } from "../workspace/staff-link-upgrade-catalog.mjs";
import { ensurePublicBookingFixture } from "../workspace/contact-public-fixture.mjs";

const stack = process.argv[2];
ensurePublicBookingFixture(stack);
const f = await seed(false),
  site = "admission-" + randomUUID().slice(0, 8),
  t = f.target;
decision(t);
const { version, customer } = await configureHours(f, site);
sql(`insert into reserve_internal.booking_form_settings values('${t}',false,'email');
insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${t}','${customer}','Synthetic','Operator')`);
const q = {
  slug: site,
  version,
  service: f.wheel,
  location: f.river,
  staff: f.mara,
  automatic: false,
};
const key = readFileSync(keyFile, "utf8").trim(),
  reader = dayReader(stack),
  date = futureMonday();
const dto = await catalogue(key, q),
  form = await reader.form(q),
  day = await reader.read({ q, date });
let rev = 0,
  kind = "STAFF_ONLY",
  paused = false,
  writer,
  second;
async function policy(mode, suspended = false) {
  if (rev && mode === kind && suspended === paused) return;
  const args = {
    target: t,
    expected: rev,
    request_key: randomUUID(),
    proposal: { mode, suspended },
  };
  const offer = await ok(
    await rpc(f.token, "admission_decision", {
      ...args,
      action: "review",
      review: null,
    }),
  );
  await ok(
    await rpc(f.token, "admission_decision", {
      ...args,
      action: "commit",
      review: offer.review,
    }),
  );
  rev++;
  kind = mode;
  paused = suspended;
}
function payload(
  start = day.starts[2],
  email = "synthetic@example.invalid",
  first = "Synthetic",
) {
  return {
    ...reviewedRequest(
      {
        selected: { q, date, start },
        people: { mode: "self", first, last: "Guest", email },
        answers: {},
      },
      dto,
      form,
    ),
    admission: rev,
    kind,
  };
}
const mailbox = new Map();
const deliver = async ({ destination, code }) => {
  mailbox.set(destination, code);
};
const identity = () => randomBytes(32).toString("hex");
async function verification(who, email) {
  const challenge = await writer.issue(q, who, email, kind);
  const proof = await writer.verify(
    q,
    who,
    email,
    kind,
    challenge,
    mailbox.get(email),
  );
  assert.ok(proof, "expected a single-use verification proof");
  return proof;
}
const count = (table) =>
  Number(
    sql(
      `select count(*) from reserve_internal.${table} where tenant_id='${t}'`,
    ),
  );
const good = (r) => (assert.ok(r.ok, r.reason), r.confirmation);
const resetAttempts = () => sql("truncate reserve_internal.guest_windows"); // isolated synthetic scenarios
try {
  await policy("INSTANT");
  let old, saved;
  if (process.argv.includes("--upgrade")) {
    const v52 = bookingTransport(stack),
      p = payload(day.starts[0]);
    delete p.kind;
    old = await v52.prepare(site, p);
    saved = good(await v52.commit(site, old));
    await v52.close();
    const tables = relations(),
      before = snapshot(tables),
      acl = authority();
    execFileSync(
      process.execPath,
      [
        "local/workspace/install-agenda.mjs",
        stack,
        "20261204050717_reserve_guest_intake.sql",
      ],
      { stdio: "inherit" },
    );
    assert.equal(snapshot(tables), before);
    const after = authority();
    for (const category of Object.keys(acl)) {
      const removed = acl[category].filter(
        (row) => !after[category].includes(row),
      );
      if (category === "functions") {
        assert.equal(removed.length, 1);
        assert.match(
          removed[0],
          /^reserve_internal\.public_booking_scope\(uuid\)\|reserve_public_scope_reader/,
        );
      } else assert.deepEqual(removed, [], category);
      for (const added of after[category].filter(
        (row) => !acl[category].includes(row),
      )) {
        assert.match(
          added,
          /guest_|booking_request|public_booking_scope|reserve_public_scope_reader/,
        );
        if (category === "execute")
          assert.doesNotMatch(
            added,
            /\|(PUBLIC|anon|authenticated|service_role)\|/,
          );
      }
    }
    console.log(
      "PASS populated v52-v53 data, evidence, receipts and catalog authority comparison",
    );
  }
  connectGuestIntake();
  writer = bookingTransport(stack, deliver);
  second = bookingTransport(stack, deliver);
  assert.ok(writer.protected);
  if (old)
    assert.deepEqual(await writer.recover(site, old.key, old.secret), saved);
  if (old && process.argv.includes("--retain-reception-fixture")) {
    writeFileSync(join(stack,"reception-v52-fixture.json"),JSON.stringify({site,key:old.key,secret:old.secret,saved}),{mode:0o600,flag:"wx"});
  }
  const fresh = identity(),
    email = "test@example.invalid",
    p = payload(day.starts[Math.floor(day.starts.length / 2)], email);
  const otherBusiness = await seed(false),
    otherSite = "admission-" + randomUUID().slice(0, 8);
  decision(otherBusiness.target);
  const foreign = await configureHours(otherBusiness, otherSite);
  const related = {
    slug: otherSite,
    version: foreign.version,
    service: otherBusiness.wheel,
    location: otherBusiness.river,
    staff: otherBusiness.mara,
  };
  const beforeIssue = count("guest_challenges");
  await second.issue(related, identity(), "default@example.invalid", "INSTANT");
  assert.equal(mailbox.has("default@example.invalid"), false);
  assert.equal(count("guest_challenges"), beforeIssue);
  // More live workers than delivery slots must be able to issue sequentially
  // without depending on an idle-pool timeout.
  const third = bookingTransport(stack, deliver);
  try {
    for (const [i, worker] of [writer, second, third].entries()) {
      const address = "sequence-" + i + "@example.invalid";
      await worker.issue(q, identity(), address, kind);
      assert.ok(
        mailbox.has(address),
        "sequential delivery from independent worker",
      );
    }
  } finally {
    await third.close();
  }
  const challenge = await writer.issue(q, fresh, email, kind);
  assert.equal(
    await second.verify(
      related,
      fresh,
      email,
      kind,
      challenge,
      mailbox.get(email),
    ),
    null,
  );
  for (let i = 0; i < 5; i++)
    assert.equal(
      await second.verify(q, fresh, email, kind, challenge, "incorrect"),
      null,
    );
  assert.equal(
    await writer.verify(q, fresh, email, kind, challenge, mailbox.get(email)),
    null,
  );
  resetAttempts();
  const proof = await verification(fresh, email);
  assert.equal(
    await writer.verify(
      q,
      fresh,
      email,
      kind,
      proof.challenge,
      mailbox.get(email),
    ),
    null,
  );
  const instant = await writer.prepare(site, p, fresh, proof);
  const missing = await writer.prepare(site, p, fresh, null);
  assert.equal(
    (await writer.commit(site, missing)).reason,
    "verification_required",
  );
  const issued = good(await writer.commit(site, instant));
  assert.match(issued.reference, /^VR-/);
  assert.deepEqual(good(await second.commit(site, instant)), issued);
  assert.equal(count("guest_operations"), 1);
  resetAttempts();
  await policy("APPROVAL_REQUIRED");
  const who = identity(),
    address = "pending@example.invalid";
  const pending = await writer.prepare(
    site,
    payload(day.starts.at(-1), address),
    who,
    await verification(who, address),
  );
  const operational = () =>
    snapshot(
      relations().filter((rel) =>
        /\.(customers|appointments|appointment_outbox|appointment_history|booking_participants|booking_answers|booking_consent_evidence|public_booking_principals)$/.test(
          rel,
        ),
      ),
    );
  const untouched = operational();
  const twins = await Promise.all([
    writer.commit(site, pending),
    second.commit(site, pending),
  ]);
  assert.deepEqual(good(twins[0]), good(twins[1]));
  const receipt = twins[0].confirmation;
  assert.equal(receipt.state, "PENDING");
  assert.equal(count("booking_requests"), 1);
  assert.equal(operational(), untouched);
  assert.ok(
    (await reader.read({ q, date })).starts.includes(day.starts.at(-1)),
  );
  assert.equal(await writer.recover(site, pending.key, identity()), null);
  assert.equal(
    (
      await writer.commit(site, {
        ...pending,
        request: { ...pending.request, start: day.starts[1] },
      })
    ).reason,
    "idempotency_conflict",
  );
  const other = identity(),
    copy = await writer.prepare(
      site,
      pending.request,
      other,
      await verification(other, address),
    );
  assert.equal((await second.commit(site, copy)).reason, "practice_contact");
  resetAttempts();
  const next = identity(),
    addr = "policy@example.invalid";
  const unsubmitted = await writer.prepare(
    site,
    payload(day.starts.at(-1), addr),
    next,
    await verification(next, addr),
  );
  const change = {
    target: t,
    expected: rev,
    request_key: randomUUID(),
    proposal: { mode: kind, suspended: true },
  };
  const offer = await ok(
    await rpc(f.token, "admission_decision", {
      ...change,
      action: "review",
      review: null,
    }),
  );
  const manager = new pg.Client({
    ...dayConnection(stack),
    user: "postgres",
    password: "postgres",
  });
  const observer = new pg.Client({
    ...dayConnection(stack),
    user: "postgres",
    password: "postgres",
  });
  await manager.connect();
  await observer.connect();
  let competing;
  try {
    await manager.query("begin isolation level serializable");
    await manager.query("set local role authenticated");
    await manager.query("select set_config('request.jwt.claims',$1,true)", [
      Buffer.from(f.token.split(".")[1], "base64url").toString(),
    ]);
    await manager.query(
      "select public.reserve_admission_decision($1,$2,$3,$4,'commit',$5)",
      [t, rev, change.request_key, change.proposal, offer.review],
    );
    const { pid } = (await manager.query("select pg_backend_pid() pid"))
      .rows[0];
    competing = second.commit(site, unsubmitted);
    const deadline = Date.now() + 4000;
    while (
      !(
        await observer.query(
          "select exists(select from pg_stat_activity where $1=any(pg_blocking_pids(pid))) waiting",
          [pid],
        )
      ).rows[0].waiting
    ) {
      assert.ok(
        Date.now() < deadline,
        "expected protected request waiting behind policy withdrawal",
      );
      await delay(5);
    }
    await manager.query("commit");
    rev++;
    paused = true;
    assert.equal((await competing).reason, "admission_changed");
  } finally {
    await manager.query("rollback");
    await manager.end();
    await observer.end();
    await competing;
  }
  withdrawDecision(t);
  const publication = sql(
    `select to_jsonb(p)::text from reserve_sample.publication p where tenant_id='${t}'`,
  );
  sql(`delete from reserve_sample.publication where tenant_id='${t}'`);
  assert.deepEqual(
    await second.recover(site, pending.key, pending.secret),
    receipt,
  );
  sql(
    `insert into reserve_sample.publication select * from jsonb_populate_record(null::reserve_sample.publication,'${publication}')`,
  );
  assert.deepEqual(
    await second.recover(site, pending.key, pending.secret),
    receipt,
  );
  const withdrawn = await second.withdraw(site, pending.key, pending.secret, 1);
  assert.equal(withdrawn.state, "WITHDRAWN");
  assert.equal(withdrawn.revision, 2);
  assert.equal(operational(), untouched);
  assert.deepEqual(
    await writer.withdraw(site, pending.key, pending.secret, 1),
    withdrawn,
  );
  decision(t);
  await policy("APPROVAL_REQUIRED");
  resetAttempts();
  console.log(
    "PASS protected instant, lost response, concurrent identical request, contact duplicate, revoked authority recovery and explicit withdrawal",
  );
  const note = randomUUID(),
    terms = randomUUID();
  for (const [item, family, type] of [
    [note, "question", "short_text"],
    [terms, "policy", "booking_terms"],
  ]) {
    sql(`begin; insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${t}','${item}','${family}',true);
  insert into reserve_internal.booking_form_revisions values('${t}','${item}','${family}',1,null,null,'${type}','Synthetic rehearsal wording',true,'{}');
  update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${t}' and id='${item}';commit`);
  }
  const current = await reader.form(q);
  const answers = {
    ["item_" + note + "_1"]: "Synthetic answer",
    ["item_" + terms + "_1"]: true,
  };
  const withEvidence = async (mode) => {
    await policy(mode);
    resetAttempts();
    const id = identity(),
      addr = mode.toLowerCase() + "@example.invalid";
    const start = (await reader.read({ q, date })).starts[0];
    const request = payload(start, addr);
    request.answers = answers;
    request.requirements.items = current.items.map((i) => [i.id, i.revision]);
    const ticket = await writer.prepare(
      site,
      request,
      id,
      await verification(id, addr),
    );
    good(await writer.commit(site, ticket));
    return ticket;
  };
  const recorded = await withEvidence("APPROVAL_REQUIRED");
  assert.deepEqual(
    JSON.parse(
      sql(
        `select evidence#>'{reviewed,answers}' from reserve_internal.booking_requests where id='${recorded.key}'`,
      ),
    ),
    answers,
  );
  await writer.withdraw(site, recorded.key, recorded.secret, 1);
  await withEvidence("INSTANT");
  assert.equal(
    sql(
      `select count(*) from reserve_internal.booking_answers where tenant_id='${t}' and item_id='${note}' and revision=1`,
    ),
    "1",
  );
  assert.equal(
    sql(
      `select count(*) from reserve_internal.booking_consent_evidence where tenant_id='${t}' and item_id='${terms}' and choice and revision=1`,
    ),
    "1",
  );
  sql(
    `update reserve_internal.booking_form_items set archived=true where tenant_id='${t}' and id in ('${note}','${terms}')`,
  );
  await policy("APPROVAL_REQUIRED");
  resetAttempts();
  console.log(
    "PASS current admission and publication withdrawal, preserved request-scoped answers and consent, protected Appointment evidence",
  );
  const { guestBoundaries } = await import("./guest-boundaries.mjs");
  const context = {
    stack,
    t,
    site,
    q,
    date,
    day,
    writer,
    second,
    policy,
    verification,
    payload,
    identity,
    resetAttempts,
    count,
    good,
    customer,
    token: f.token,
    mailbox,
    deliver,
    reader,
  };
  await guestBoundaries(context);
  if (process.argv.includes("--browser")) {
    // Four concurrent burst calls can leave all four role slots idle in
    // two pools. Browser startup is not a reliable idle-eviction timer.
    const sessions = () => Number(sql(
      "select count(*) from pg_stat_activity where usename='reserve_sample_commit_transport'",
    ));
    const held = sessions();
    const closing = [writer, second];
    writer = second = undefined;
    await Promise.all(closing.map(worker => worker.close()));
    assert.equal(sessions(), 0, "Burst workers released the commit role before browser admission");
    console.log("PASS guest burst handoff, commit sessions before/after close", held, 0);
    const { guestBrowser } = await import("./guest-browser.mjs");
    await guestBrowser(context);
    if (!process.argv.includes("--quick")) {
      writer = bookingTransport(stack, deliver);
      second = bookingTransport(stack, deliver);
    }
  }
  if (!process.argv.includes("--quick")) {
    const { guestMeasurements } = await import("./guest-measurements.mjs");
    await guestMeasurements({ ...context, writer, second });
  }
} finally {
  await reader.close();
  await writer?.close();
  await second?.close();
}
