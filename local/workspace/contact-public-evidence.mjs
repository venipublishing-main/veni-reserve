import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { readFileSync } from "node:fs";
import {
  seed,
  keyFile,
  decision,
  configureHours,
} from "../published-catalogue/fixture.mjs";
import { seedForm } from "../published-catalogue/form-fixture.mjs";
import { ensurePublicBookingFixture } from "./contact-public-fixture.mjs";
import { catalogue } from "../published-catalogue/contract.mjs";
import {
  bookingTransport,
  reviewedRequest,
} from "../published-catalogue/public-booking.mjs";
import { dayReader } from "../published-catalogue/day-reader.mjs";
import { futureMonday } from "../published-catalogue/proposal-acceptance.mjs";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";
const stack = dirname(keyFile);
ensurePublicBookingFixture(stack);
let reader, writer, closed;
try {
  reader = dayReader(stack);
  writer = bookingTransport(stack);
  assert.ok(
    reader && writer,
    "Local public booking reader and writer are required",
  );
  const slug = "contact-" + randomUUID().slice(0, 8);
  // Unknown selections and receipt keys exercise both restricted connections before seeding.
  assert.equal(
    await reader.form({
      slug,
      version: randomUUID(),
      location: randomUUID(),
      service: randomUUID(),
      staff: randomUUID(),
      automatic: false,
    }),
    null,
  );
  assert.equal(await writer.recover(slug, randomUUID(), randomUUID()), null);
  const f = await seed(false);
  decision(f.target);
  const { version } = await configureHours(f, slug);
  seedForm(f);
  const q = {
      slug,
      version,
      service: f.wheel,
      location: f.river,
      staff: f.mara,
      automatic: false,
    },
    date = futureMonday();
  const dto = await catalogue(readFileSync(keyFile, "utf8"), q),
    form = await reader.form(q),
    day = await reader.read({ q, date }),
    answers = {};
  for (const i of form.items) {
    const k = "item_" + i.id + "_" + i.revision;
    if (i.kind === "single_choice") answers[k] = i.rules.options[0].id;
    else if (i.kind === "marketing") answers[k] = false;
    else if (i.required) answers[k] = true;
  }
  const request = reviewedRequest(
    {
      selected: { q, date, start: day.starts[0] },
      people: {
        mode: "self",
        first: "Sage",
        last: "Clay",
        email: "original@example.invalid",
      },
      answers,
    },
    dto,
    form,
  );
  const proof = await writer.prepare(slug, request),
    result = await writer.commit(slug, proof);
  assert.ok(result.ok);
  const customer = sql(
    `select primary_customer_id from reserve_internal.booking_people_context where tenant_id='${f.target}' and destination='original@example.invalid'`,
  );
  const evidence = () =>
    [
      "appointments",
      "appointment_history",
      "booking_participants",
      "booking_people_context",
      "booking_answers",
      "booking_consent_evidence",
      "public_booking_principals",
      "public_booking_receipts",
      "appointment_outbox",
    ].map((t) =>
      sql(
        `select coalesce(jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text),'[]') from reserve_internal.${t} x where tenant_id='${f.target}'`,
      ),
    );
  const before = evidence();
  for (const v of before) assert.ok(JSON.parse(v).length > 0);
  const call = (name, args) =>
    rpc(f.token, name, { target: f.target, ...args }).then(ok);
  const profile = await call("customer_profile", { customer });
  assert.equal(profile.email, "original@example.invalid");
  assert.equal(profile.revision, 1);
  const d = {
      customer,
      expected: 1,
      request_key: randomUUID(),
      contacts: { email: "corrected@example.invalid", telephone: null },
    },
    offer = await call("review_contacts", d);
  assert.equal(
    (await call("correct_contacts", { ...d, review: offer.review })).revision,
    2,
  );
  assert.deepEqual(await call("customer_profile", { customer }), {
    ...profile,
    email: d.contacts.email,
    revision: profile.revision + 1,
  });
  assert.deepEqual(evidence(), before);
  assert.deepEqual(
    await writer.recover(slug, proof.key, proof.secret),
    result.confirmation,
  );
  const denied = await rpc(f.token, "creation_review", {
    target: f.target,
    customer,
    service: f.wheel,
    location: f.river,
    practitioner: f.mara,
    start_ms: day.starts.at(-1),
  });
  assert.equal((await denied.json()).message, "evidence_required");
  console.log(
    "PASS genuine public-origin profile correction retained principal, receipt, participant, original destination/name, answers, consent, history and outbox; mandatory booking evidence remains enforced",
  );
} finally {
  closed = await Promise.allSettled([reader?.close(), writer?.close()]);
}
// Reached only when the evidence assertions succeeded.
const failure = closed.find((result) => result.status === "rejected");
if (failure) throw failure.reason;
