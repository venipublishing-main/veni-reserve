import {withFixtureClock} from "../practitioner-schedules/fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { URLSearchParams } from "node:url";
import { bookingTransport } from "./public-booking.mjs";
import { listen } from "./server.mjs";
import { approve, keyFile } from "./fixture.mjs";
import { publicClient } from "./commit-http.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { mutate, referenceBook } from "./commit-acceptance.mjs";
import { sql, rpc, ok } from "../practitioner-schedules/fixture.mjs";
import { committed } from "../practitioner-schedules/engine-fixture.mjs";

const path = "/proposal/alder-clay";
const receiptRef = (html) => {
  const ref = html.match(/VR-[A-F0-9]{20}/)?.[0];
  assert(ref);
  return ref;
};
function evidence(f, ref) {
  const id = referenceBook(ref);
  const where = `tenant_id='${f.target}' and appointment_id='${id}'`;
  const rows = (table, filter = where) =>
    JSON.parse(
      sql(
        `select coalesce(jsonb_agg(to_jsonb(r) order by to_jsonb(r)::text),'[]') from reserve_internal.${table} r where ${filter}`,
      ),
    );
  const one = (table, filter) => {
    const records = rows(table, filter);
    assert.equal(records.length, 1, table);
    return records[0];
  };
  const appointment = one(
    "appointments",
    `tenant_id='${f.target}' and id='${id}'`,
  );
  const participant = one("booking_participants");
  const customer = one(
    "customers",
    `tenant_id='${f.target}' and id='${participant.customer_id}'`,
  );
  const context = one("booking_people_context");
  const receipt = one("public_booking_receipts");
  assert.equal(context.booker_customer_id, customer.id);
  assert.equal(context.primary_customer_id, customer.id);
  assert.equal(receipt.principal_id, appointment.origin_principal_id);
  assert.equal(receipt.confirmation.reference, ref);
  return {
    appointment,
    participant,
    customer,
    context,
    receipt,
    principal: one(
      "public_booking_principals",
      `tenant_id='${f.target}' and id='${receipt.principal_id}'`,
    ),
    profile: one(
      "customer_profiles",
      `tenant_id='${f.target}' and customer_id='${customer.id}'`,
    ),
    answers: rows("booking_answers"),
    consent: rows("booking_consent_evidence"),
    history: rows("appointment_history"),
    outbox: rows("appointment_outbox"),
  };
}
export async function journeyAcceptance(f, ids) {
  const key = readFileSync(keyFile, "utf8"),
    stack = dirname(keyFile);
  const date = new Date(Date.parse(futureMonday() + "T12:00Z") + 49 * 86400000)
    .toISOString()
    .slice(0, 10);
  let prepareMs, attempts;
  async function serve(work) {
    const server = await listen(
      key,
      0,
      stack,
      undefined,
      undefined,
      undefined,
      (options) => {
        const db = bookingTransport(options);
        return {
          ...db,
          async prepare(...args) {
            const mark = performance.now();
            const ticket = await db.prepare(...args);
            prepareMs = performance.now() - mark;
            return ticket;
          },
          async commit(...args) {
            const result = await db.commit(...args);
            attempts = result.attempt;
            return result;
          },
        };
      },
    );
    try {
      await work("http://127.0.0.1:" + server.address().port);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
  async function journey(base, service, location, selection, jar) {
    const t = performance.now(),
      times = {};
    const root = "/catalogue/alder-clay";
    const catalog = async (query = "") => {
      const response = await globalThis.fetch(base + root + query, {
        headers: { Accept: "application/json" },
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const business = await catalog();
    const common = { version: business.version, service };
    const selected = await catalog("?" + new URLSearchParams(common));
    if (service === f.wheel) assert.equal(selected.selection.location, f.river);
    else {
      assert.deepEqual(
        selected.locations.map((x) => x.id).sort(),
        [f.river, f.remote].sort(),
      );
      assert(!selected.selection.location);
    }
    await catalog(
      "?" + new URLSearchParams({ ...common, location, ...selection }),
    );
    times.catalogue = performance.now() - t;
    const c = publicClient(
      base,
      new URLSearchParams({ ...common, location, ...selection, date }),
      ids,
    );
    let mark = performance.now();
    const starts = await c.starts();
    const start = selection.mode
      ? Date.parse(date + "T12:00:00+02:00")
      : starts[0];
    assert(starts.includes(start));
    times.availability = performance.now() - mark;
    mark = performance.now();
    const session = await c.review(start, jar);
    times.formAndReview = performance.now() - mark;
    mark = performance.now();
    const committedResponse = await session.book();
    assert.equal(committedResponse.headers.get("location"), path);
    times.commit = performance.now() - mark;
    mark = performance.now();
    assert.equal((await session.req()).status, 200);
    assert.match(session.html(), /original booking confirmation/);
    const ref = receiptRef(session.html());
    times.recovery = performance.now() - mark;
    times.total = performance.now() - t;
    times.reviewTicket = prepareMs;
    assert(attempts >= 1 && attempts <= 3);
    console.log("M5.5 protected writer attempts", attempts);
    console.log(
      "M5.5 HTTP journey milliseconds",
      selection.mode ?? "named",
      JSON.stringify(
        Object.fromEntries(
          Object.entries(times).map(([k, v]) => [k, Math.round(v)]),
        ),
      ),
    );
    const proof = evidence(f, ref);
    assert.equal(proof.appointment.start_ms, start);
    assert.equal(proof.appointment.location_id, location);
    assert.equal(proof.appointment.service_id, service);
    assert.equal(proof.appointment.staff_id, selection.staff ?? f.hidden);
    assert.equal(proof.appointment.duration_minutes, 60);
    assert.equal(
      proof.appointment.price_minor_units,
      service === f.wheel ? 45000 : 32000,
    );
    assert.equal(proof.history.length, 1);
    assert.equal(proof.history[0].actor_principal_id, proof.principal.id);
    assert.equal(proof.outbox.length, 1);
    assert.equal(proof.outbox[0].processing_state, "PENDING");
    assert.equal(proof.outbox[0].event_type, "appointment.created");
    assert.equal(proof.consent.length, 3);
    assert.equal(
      proof.consent.find((x) => x.item_id === ids.marketing).choice,
      false,
    );
    assert.equal(proof.answers.length, service === f.wheel ? 1 : 0);
    for (const answer of [...proof.answers, ...proof.consent]) {
      assert.equal(
        answer.revision,
        Number(
          sql(
            `select published_revision from reserve_internal.booking_form_items where tenant_id='${f.target}' and id='${answer.item_id}'`,
          ),
        ),
      );
    }
    if (selection.mode) {
      assert.equal(proof.receipt.confirmation.staff, "No preference");
      assert(!session.html().includes(f.hidden));
    }
    return { session, ref, proof };
  }
  await serve(async (base) => {
    const first = await journey(base, f.wheel, f.river, { staff: f.mara });
    const { session, ref, proof } = first;
    const nonce = session
      .html()
      .match(
        /value="again"><input type="hidden" name="nonce" value="([a-f0-9]{64})"/,
      )[1];
    const oldCookie = [...session.jar.values()].join("; ");
    const again = (headers, token = nonce) =>
      session.req(path, { action: "again", nonce: token }, headers);
    assert.equal(
      (await again({ origin: "https://example.invalid" })).status,
      403,
    );
    assert.equal((await again({}, "0".repeat(64))).status, 403);
    const [repeat, replay] = await Promise.all([
      again(),
      session.book({ cookie: oldCookie }),
    ]);
    assert.equal(repeat.headers.get("location"), "/catalogue/alder-clay");
    assert.equal(replay.headers.get("location"), path);
    assert.deepEqual(replay.headers.getSetCookie(), []);
    const second = await journey(
      base,
      f.wheel,
      f.river,
      { mode: "NO_PREFERENCE" },
      session.jar,
    );
    for (const [one, two] of [
      [ref, second.ref],
      [proof.receipt.request_key, second.proof.receipt.request_key],
      [proof.principal.id, second.proof.principal.id],
      [proof.customer.id, second.proof.customer.id],
    ])
      assert.notEqual(one, two);
    assert.deepEqual(evidence(f, ref), proof);
    assert.equal(
      (await session.req(path, null, { cookie: oldCookie })).status,
      200,
    );
    assert.equal(receiptRef(session.html()), ref);
    for (const [b, states] of [
      [first, ["CHECKED_IN", "IN_PROGRESS", "COMPLETED"]],
      [second, ["NO_SHOW"]],
    ]) {
      for (const [i, status] of states.entries()) {
        const change=async()=>committed(
          await mutate(f, "status_changed", b.proof.appointment.id, i + 1, {
            new_status: status,
          }),
        );
        if(status==="NO_SHOW") await withFixtureClock(Number(b.proof.appointment.start_ms)+900000,change);
        else await change();
      }
      const record = await ok(
        await rpc(f.token, "operator_appointment", {
          target: f.target,
          booking: b.proof.appointment.id,
        }),
      );
      assert.equal(record.status, states.at(-1));
      const after = evidence(f, b.ref);
      for (const prop of [
        "receipt",
        "participant",
        "context",
        "answers",
        "consent",
        "principal",
      ])
        assert.deepEqual(after[prop], b.proof[prop]);
      assert.deepEqual(
        after.history.map((x) => x.revision).sort(),
        Array.from({ length: states.length + 1 }, (_, i) => i + 1),
      );
      assert(
        after.history
          .filter((x) => x.revision > 1)
          .every((x) => x.actor_user_id && x.action_source === "ADMIN"),
      );
    }
    console.log(
      "PASS deliberate repeat and late replay; two references, independent identities, exact evidence, original receipt and authenticated terminal lifecycles",
    );
  });
  // A scoped fixed-price fixture for the multi-location journey. Restore before later suites.
  const configure = (fixed) => {
    sql(`begin; update reserve_internal.services set price_display='${fixed ? "AMOUNT" : "FROM"}' where id='${f.hand}';
      update reserve_internal.eligibility_links set duration_override_minutes=${fixed ? "null" : "90"},price_override_minor_units=${fixed ? "null" : "29000"}
      where tenant_id='${f.target}' and staff_id='${f.hidden}' and service_id='${f.hand}';commit`);
    f.version = approve(f.target);
  };
  try {
    configure(true);
    await serve(async (base) => {
      const selection = (service, location) =>
        new URLSearchParams({
          version: f.version,
          service,
          location,
          staff: f.mara,
          date,
        });
      const wheel = publicClient(base, selection(f.wheel, f.river), ids);
      const draft = await wheel.review((await wheel.starts())[0]);
      const hand = selection(f.hand, f.remote);
      const remote = publicClient(base, hand, ids);
      const stamp = (await remote.starts())[0];
      assert.equal(
        (await draft.req(path + "?" + hand + "&start=" + stamp)).status,
        303,
      );
      assert.equal((await draft.req()).status, 200);
      assert.match(draft.html(), /value="ash@example.invalid"/);
      assert.match(draft.html(), /Online studio/);
      const nonce = draft
        .html()
        .match(/name="nonce" value="([a-f0-9]{64})"/)[1];
      await draft.req(path, {
        action: "details",
        nonce,
        mode: "self",
        first: "Ash",
        last: "Clay",
        email: "ash@example.invalid",
      });
      await draft.req();
      assert(!draft.html().includes("item_" + ids.material));
      assert.match(
        draft.html(),
        /I acknowledge the fictional studio booking terms/,
      );
      console.log(
        "PASS changing service and location retains valid contact and removes inapplicable question",
      );
    });
    await serve((base) => journey(base, f.hand, f.remote, { staff: f.mara }));
    console.log(
      "PASS explicit eligible Location on fixed-price multi-location commitment",
    );
  } finally {
    configure(false);
  }
}
