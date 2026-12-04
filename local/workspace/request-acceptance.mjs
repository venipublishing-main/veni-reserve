import assert from "node:assert/strict";
import console from "node:console";
import process from "node:process";
import { URL } from "node:url";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";
import {
  seed,
  configureHours,
  keyFile,
  decision,
  withdrawDecision,
} from "../published-catalogue/fixture.mjs";
import { dayReader } from "../published-catalogue/day-reader.mjs";
import { catalogue } from "../published-catalogue/contract.mjs";
import { connectGuestIntake } from "../published-catalogue/commit-fixture.mjs";
import {
  bookingTransport,
  reviewedRequest,
  fixedOffer,
} from "../published-catalogue/public-booking.mjs";
import { futureMonday } from "../published-catalogue/proposal-acceptance.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";
import { authority } from "./staff-link-upgrade-catalog.mjs";
import { ensurePublicBookingFixture } from "./contact-public-fixture.mjs";

const stack = process.argv[2];
ensurePublicBookingFixture(stack);
connectGuestIntake();
const f = await seed(false),
  t = f.target,
  site = "admission-" + randomUUID().slice(0, 8);
decision(t);
sql(
  `update reserve_internal.services set price_display='AMOUNT' where tenant_id='${t}' and id='${f.hand}';
   update reserve_internal.eligibility_links set duration_override_minutes=null,price_override_minor_units=null where tenant_id='${t}' and staff_id='${f.hidden}' and service_id='${f.hand}'`,
);
const { version, customer } = await configureHours(f, site);
const note = randomUUID(),
  policyItem = randomUUID();
sql(`begin;insert into reserve_internal.booking_form_settings values('${t}',false,'email');
insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname,email) values('${t}','${customer}','Synthetic','Operator','operator@example.invalid');
insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${t}','${note}','question',true),('${t}','${policyItem}','policy',true);
insert into reserve_internal.booking_form_revisions values ('${t}','${note}','question',1,'${f.wheel}',null,'short_text','Synthetic response',true,'{}'),
 ('${t}','${policyItem}','policy',1,'${f.wheel}',null,'booking_terms','Synthetic policy',true,'{}');
update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${t}';commit`);
const q = {
  slug: site,
  version,
  service: f.wheel,
  location: f.river,
  staff: f.mara,
  automatic: false,
};
const reader = dayReader(stack),
  mail = new Map(),
  guest = bookingTransport(stack, async ({ destination, code }) =>
    mail.set(destination, code),
  );
const date = futureMonday(),
  dto = await catalogue(readFileSync(keyFile, "utf8").trim(), q),
  form = await reader.form(q),
  day = await reader.read({ q, date });
let mode,
  rev = 0;
async function policy(
  next,
  suspended = false,
  service = null,
  refresh = false,
) {
  if (refresh)
    rev = (
      await ok(
        await rpc(f.token, "admission_configuration", {
          target: t,
          after_service: null,
        }),
      )
    ).business.revision;
  const args = {
    target: t,
    expected: rev,
    request_key: randomUUID(),
    proposal: service ? { mode: next, service } : { mode: next, suspended },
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
  if (!service) mode = next;
  rev++;
}
const resetAttempts = () => sql("truncate reserve_internal.guest_windows");
async function prepare(
  start = day.starts.at(-1),
  email = randomUUID() + "@example.invalid",
  first = "Synthetic",
  localDate = date,
  selection = q,
  kind = mode,
  identity = null,
) {
  const selectedDto =
      selection === q
        ? dto
        : await catalogue(readFileSync(keyFile, "utf8").trim(), selection),
    selectedForm = selection === q ? form : await reader.form(selection);
  const id = identity ?? randomBytes(32).toString("hex"),
    p = {
      ...reviewedRequest(
        {
          selected: { q: selection, date: localDate, start },
          people: { mode: "self", first, last: "Guest", email },
          answers:
            selection.service !== q.service
              ? {}
              : {
                  ["item_" + note + "_1"]: "Original response",
                  ["item_" + policyItem + "_1"]: true,
                },
        },
        selectedDto,
        selectedForm,
      ),
      kind,
      admission: rev,
    };
  assert.ok(
    fixedOffer(p),
    "The synthetic booking must have one fixed public offer",
  );
  const challenge = await guest.issue(selection, id, email, kind),
    proof = await guest.verify(
      selection,
      id,
      email,
      kind,
      challenge,
      mail.get(email),
    );
  assert.ok(proof);
  return guest.prepare(site, p, id, proof);
}
async function submit(...args) {
  const ticket = await prepare(...args);
  const result = await guest.commit(site, ticket);
  assert.ok(result.ok, result.reason);
  return { ...ticket, result: result.confirmation };
}
const args = (id, which = "ACCEPTED") => ({
  target: t,
  request_id: id,
  expected: 1,
  decision: which,
  reason: which === "DECLINED" ? "cannot_accommodate" : null,
  operation: randomUUID(),
});
const call = (a, action, review = null, token = f.token) =>
  rpc(token, "request_decision", { ...a, action, review });
const offer = async (a, token = f.token) => ({
  ...a,
  review: (await ok(await call(a, "review", null, token))).review,
});
const commit = (a, token = f.token) => call(a, "commit", a.review, token);
const fail = async (res, expected) => {
  const body = await res.json();
  assert.ok(
    !res.ok && expected.includes(body.message),
    "unexpected outcome " + res.status + " " + body.message,
  );
};
const count = (table) =>
  Number(
    sql(
      `select count(*) from reserve_internal.${table} where tenant_id='${t}'`,
    ),
  );
const queue = (filter_state = "PENDING", token = f.token) =>
  rpc(token, "request_queue", {
    target: t,
    filter_state,
    before_id: null,
    before_time: null,
  });
const detail = (id, token = f.token) =>
  rpc(token, "request_detail", { target: t, request_id: id });
try {
  await policy("INSTANT");
  const historic = await submit(day.starts[0]);
  await policy("APPROVAL_REQUIRED");
  resetAttempts();
  const pending = await submit(),
    withdrawn = await submit();
  await guest.withdraw(site, withdrawn.key, withdrawn.secret, 1);
  const expired = await submit();
  const clock = sql(
    "select pg_get_functiondef('reserve_internal.guest_time()'::regprocedure)",
  );
  const setClock = (expr) =>
    sql(
      "begin;grant reserve_guest_executor to postgres;create or replace function reserve_internal.guest_time() returns timestamptz language sql volatile set search_path='' as $$select " +
        expr +
        "$$;revoke reserve_guest_executor from postgres;commit",
    );
  const originalClock = (def) =>
    sql(
      "begin;grant reserve_guest_executor to postgres;" +
        def +
        ";revoke reserve_guest_executor from postgres;commit",
    );
  try {
    setClock("clock_timestamp()+interval '25 hours'");
    await guest.cleanup();
  } finally {
    originalClock(clock);
  }
  assert.equal(
    sql(
      `select state from reserve_internal.booking_request_events where id='${expired.key}' order by revision desc limit 1`,
    ),
    "EXPIRED",
  );
  const live = await submit();
  resetAttempts();
  if (process.argv.includes("--upgrade")) {
    const tables = relations().filter(
      (x) => !["reserve.permissions", "reserve.role_permissions"].includes(x),
    );
    const mapping = () =>
      sql(
        "select role_id,permission_code from reserve.role_permissions order by 1,2",
      ).split(/\r?\n/);
    const catalogueCodes = () =>
      sql("select code from reserve.permissions order by 1").split(/\r?\n/);
    const oldMapping = mapping(),
      oldCodes = catalogueCodes();
    const before = snapshot(tables),
      acl = authority();
    execFileSync(
      process.execPath,
      [
        "local/workspace/install-agenda.mjs",
        stack,
        "20261204135308_reserve_reception_decisions.sql",
      ],
      { stdio: "inherit" },
    );
    assert.equal(snapshot(tables), before);
    const added = [
      "requests.accept",
      "requests.decline",
      "requests.list",
      "requests.read",
    ];
    assert.deepEqual(
      catalogueCodes().filter((c) => !oldCodes.includes(c)),
      added,
    );
    const newCodes = catalogueCodes();
    assert.ok(oldCodes.every((c) => newCodes.includes(c)));
    const mapped = mapping();
    assert.ok(oldMapping.every((x) => mapped.includes(x)));
    assert.deepEqual(
      mapped.filter((x) => !oldMapping.includes(x)),
      [1, 2, 3].flatMap((n) =>
        added.map((c) => "10000000-0000-4000-8000-00000000000" + n + "|" + c),
      ),
    );
    await fail(await call(args(live.key), "review"), [
      "publication_unavailable",
    ]);
    const after = authority(),
      replaced =
        /\.(guard_appointment|enforce_public_admission|require_guest_operation|guest_receipt|guest_begin|workspace_context)\(/;
    for (const field of Object.keys(acl)) {
      const removed = acl[field].filter((r) => !after[field].includes(r));
      if (field === "functions") {
        assert.equal(removed.length, 6);
        assert.ok(removed.every((r) => replaced.test(r)));
      } else assert.deepEqual(removed, [], field);
      for (const row of after[field].filter((r) => !acl[field].includes(r))) {
        assert.match(
          row,
          /request_|reserve_request_executor|conversion_matches|guest_limits|guard_appointment|enforce_public_admission|require_guest_operation|guest_receipt|guest_begin|workspace_context|reception_/,
        );
        if (
          field === "execute" &&
          /\|(anon|authenticated|service_role|PUBLIC)\|/.test(row)
        )
          assert.match(
            row,
            /request_(detail|queue|decision)\(.+\)\|authenticated\|EXECUTE/,
          );
      }
    }
    const inventory = {};
    for (const field of Object.keys(acl)) {
      const normalize = (row) =>
        field === "functions" ? row.split("|").slice(0, 2).join("|") : row;
      inventory[field] = {
        removed: acl[field]
          .filter((r) => !after[field].includes(r))
          .map(normalize)
          .sort(),
        added: after[field]
          .filter((r) => !acl[field].includes(r))
          .map(normalize)
          .sort(),
      };
    }
    const expectedInventory = JSON.parse(
      readFileSync(
        new URL("./request-upgrade-inventory.json", import.meta.url),
        "utf8",
      ),
    );
    assert.deepEqual(
      inventory,
      expectedInventory,
      "Installed v54 authority changes must exactly match the migration inventory",
    );
    mkdirSync(".tmp/request-evidence", { recursive: true });
    writeFileSync(
      ".tmp/request-evidence/v54-authority.json",
      JSON.stringify(inventory, null, 2) + "\n",
    );
    console.log(
      "PASS populated v53 upgrade, preserved pending, withdrawn, expired and instant records and authority deltas",
    );
  }
  sql(
    readFileSync(new URL("./request-publication.sql", import.meta.url), "utf8"),
  );
  assert.deepEqual(
    await guest.recover(site, historic.key, historic.secret),
    historic.result,
  );
  if (process.argv.includes("--verify-v52")) {
    const fixture = join(stack, "reception-v52-fixture.json");
    try {
      const old = JSON.parse(readFileSync(fixture, "utf8"));
      assert.deepEqual(
        await guest.recover(old.site, old.key, old.secret),
        old.saved,
      );
    } finally {
      unlinkSync(fixture);
    }
    console.log(
      "PASS original v52 protected receipt recovered after v54 adoption",
    );
  }
  const list = await ok(await queue());
  assert.ok(list.items.some((x) => x.id === live.key));
  assert.ok(!JSON.stringify(list).includes("@"));
  const original = await ok(await detail(live.key));
  assert.equal(original.responses["item_" + note + "_1"], "Original response");
  const a = await offer(args(live.key)),
    total = count("appointments"),
    ops = count("guest_operations");
  assert.deepEqual(await ok(await call(a, "receipt", a.review)), {
    recorded: false,
  });
  const receipt = await ok(await commit(a));
  assert.equal(receipt.decision, "ACCEPTED");
  assert.equal(count("appointments"), total + 1);
  assert.equal(count("guest_operations"), ops);
  assert.deepEqual(await ok(await commit(a)), receipt);
  assert.deepEqual(await ok(await call(a, "receipt", a.review)), receipt);
  const status = await guest.recover(site, live.key, live.secret);
  assert.equal(status.appointment_reference, receipt.reference);
  assert.equal(status.state, "ACCEPTED");
  await assert.rejects(guest.withdraw(site, live.key, live.secret, 1));
  assert.equal(
    sql(`select count(*) from reserve_internal.booking_answers a join reserve_internal.guest_operations o on o.id='${live.key}'
 where a.appointment_id='${receipt.appointment}' and a.captured_at=o.submitted and a.channel='customer_booking'`),
    "1",
  );
  assert.equal(
    sql(`select count(*) from reserve_internal.booking_consent_evidence e join reserve_internal.guest_operations o on o.id='${live.key}'
 where e.appointment_id='${receipt.appointment}' and e.captured_at=o.submitted and e.choice and e.channel='customer_booking'`),
    "1",
  );
  assert.equal(
    sql(`select count(*) from reserve_internal.appointments a join reserve_internal.guest_operations o on o.id='${live.key}'
 where a.id='${receipt.appointment}' and a.origin_principal_id=o.actor and a.actor_user_id='${receipt.actor}' and a.booking_source='PUBLIC_BOOKING' and a.action_source='ADMIN'`),
    "1",
  );
  await fail(
    await call(
      { ...a, decision: "DECLINED", reason: "other" },
      "receipt",
      a.review,
    ),
    ["review_mismatch", "request_conflict"],
  );
  const nextStart = (await reader.read({ q, date })).starts[0];
  resetAttempts();
  const reject = await submit(nextStart),
    de = await offer(args(reject.key, "DECLINED"));
  const customers = count("customers");
  assert.equal((await ok(await commit(de))).decision, "DECLINED");
  assert.equal(count("customers"), customers);
  assert.equal(count("appointments"), total + 1);
  withdrawDecision(t);
  assert.equal(
    (await guest.recover(site, reject.key, reject.secret)).state,
    "DECLINED",
  );
  assert.deepEqual(await guest.recover(site, live.key, live.secret), status);
  decision(t);
  assert.equal(
    (await guest.recover(site, pending.key, pending.secret)).state,
    "EXPIRED",
  );
  assert.equal(
    (await guest.recover(site, withdrawn.key, withdrawn.secret)).state,
    "WITHDRAWN",
  );
  const moveBase = { target: t, booking: receipt.appointment, expected: 1 };
  const move = await ok(
    await rpc(f.token, "appointment_move_day", { ...moveBase, on_date: date }),
  );
  const alternative = move.starts.find((ms) => ms !== original.start_ms);
  assert.ok(alternative);
  await ok(
    await rpc(f.token, "move_scheduled_appointment", {
      ...moveBase,
      request_key: randomUUID(),
      service: f.wheel,
      location: f.river,
      practitioner: f.mara,
      start_ms: alternative,
      review: move.review,
      receipt_only: false,
    }),
  );
  await ok(
    await rpc(f.token, "cancel_scheduled_appointment", {
      ...moveBase,
      expected: 2,
      request_key: randomUUID(),
      reason: "CUSTOMER_REQUEST",
      receipt_only: false,
    }),
  );
  assert.deepEqual(await guest.recover(site, live.key, live.secret), status);
  assert.equal(
    sql(
      `select status from reserve_internal.appointments where id='${receipt.appointment}'`,
    ),
    "CANCELLED",
  );
  console.log(
    "PASS current authority, reviewed conversion, immutable respondent evidence, public origin, approving membership, exact receipts and decline",
  );
  const free = async (localDate = date) =>
    (await reader.read({ q, date: localDate })).starts[0];
  const context = {
    stack,
    f,
    t,
    date,
    site,
    q,
    reader,
    guest,
    prepare,
    submit,
    args,
    offer,
    commit,
    call,
    queue,
    detail,
    fail,
    count,
    free,
    resetAttempts,
    clock,
    setClock,
    originalClock,
    policy,
    note,
    customer,
  };
  if (
    !process.argv.some((v) =>
      ["--bench", "--races-only", "--browser-only"].includes(v),
    )
  )
    await (await import("./request-boundaries.mjs")).requestBoundaries(context);
  if (
    process.argv.includes("--races") ||
    process.argv.includes("--races-only") ||
    process.argv.includes("--upgrade")
  )
    await (await import("./request-races.mjs")).requestRaces(context);
  if (process.argv.includes("--bench"))
    await (
      await import("./request-measurements.mjs")
    ).requestMeasurements(context);
  if (
    process.argv.includes("--browser") ||
    process.argv.includes("--browser-only")
  )
    await (
      await import("./request-browser.mjs")
    ).requestBrowser({ f, t, submit, reader, q, date, guest, resetAttempts });
} finally {
  await reader.close();
  await guest.close();
}
