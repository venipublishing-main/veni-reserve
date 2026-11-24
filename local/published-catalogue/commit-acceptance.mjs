import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import {
  keyFile,
  slug,
  decision,
  approve,
  configureHours,
} from "./fixture.mjs";
import { seedForm } from "./form-fixture.mjs";
import { rpc, ok, sql, uuid } from "../practitioner-schedules/fixture.mjs";
import { committed } from "../practitioner-schedules/engine-fixture.mjs";
import { submitOperatorBooking } from "../../app/lib/operator-booking.server.ts";
import { changeOperatorAppointment } from "../../app/lib/operator-appointment.server.ts";
import { catalogue } from "./contract.mjs";
import { dayReader } from "./day-reader.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { snapshot, relations } from "./form-upgrade.mjs";
import { bookingTransport, reviewedRequest } from "./public-booking.mjs";
import { raceChanges } from "./commit-races.mjs";
const durable = [
  "customers",
  "customer_profiles",
  "public_booking_principals",
  "appointments",
  "booking_participants",
  "booking_people_context",
  "booking_answers",
  "booking_consent_evidence",
  "appointment_history",
  "public_booking_receipts",
  "appointment_outbox",
];
export const referenceBook = (ref) => {
  assert.match(ref, /^VR-[A-F0-9]{20}$/);
  return uuid(
    sql(
      `select id from reserve_internal.appointments where booking_ref='${ref}'`,
    ),
  );
};
export const mutate = (f, operation, booking, expected, fields = {}) =>
  changeOperatorAppointment((op, args) => rpc(f.token, op, args), {
    operation,
    args: {
      target: f.target,
      booking,
      expected,
      request_key: randomUUID(),
      ...fields,
    },
  });
export const operator = (f, start) =>
  submitOperatorBooking(
    (args) => rpc(f.token, "create_operator_appointment", args),
    {
      target: f.target,
      service: f.wheel,
      location: f.river,
      customer: f.customer,
      start_ms: start,
      selection: "NAMED",
      practitioner: f.mara,
      request_key: randomUUID(),
    },
  );
export async function commitAcceptance(f, foreign, ids) {
  const stack = dirname(keyFile),
    key = readFileSync(keyFile, "utf8"),
    reader = dayReader(stack),
    writer = bookingTransport(stack);
  const operating = durable.map((t) => "reserve_internal." + t),
    metrics = [];
  const measured = async (label, work) => {
    const t = performance.now();
    const out = await work;
    metrics.push({
      label,
      ms: Math.round(performance.now() - t),
      attempt: out.attempt ?? out.attempts,
      ok: out.ok,
      reason: out.reason,
    });
    return out;
  };
  const dateAt = (n) =>
    new Date(Date.parse(futureMonday() + "T12:00Z") + n * 86400000)
      .toISOString()
      .slice(0, 10);
  async function proposal(
    n = 0,
    automatic = false,
    tenant = f,
    slugValue = slug,
  ) {
    const q = {
      slug: slugValue,
      version: tenant.version,
      service: tenant.wheel,
      location: tenant.river,
      staff: automatic ? null : tenant.mara,
      automatic,
    };
    const date = dateAt(n),
      dto = await catalogue(key, q),
      form = await reader.form(q),
      day = await reader.read({ q, date });
    assert(day?.starts.length, "Fixture needs an available start on " + date);
    const answers = {};
    for (const i of form.items) {
      const k = "item_" + i.id + "_" + i.revision;
      if (i.kind === "single_choice") answers[k] = i.rules.options[0].id;
      else if (i.kind === "marketing") answers[k] = false;
      else if (i.required) answers[k] = true;
    }
    return reviewedRequest(
      {
        selected: { q, date, start: day.starts[0] },
        people: {
          first: "Ash",
          last: "Clay",
          mode: "self",
          email: "ash@example.invalid",
        },
        answers,
      },
      dto,
      form,
    );
  }
  const prepare = (p, business = slug) => writer.prepare(business, p);
  const submit = (s, label = "named", business = slug) =>
    measured(label, writer.commit(business, s));
  function identity(r) {
    assert.equal(r.ok, true, JSON.stringify(r));
    return referenceBook(r.confirmation.reference);
  }
  function count(stamp) {
    return Number(
      sql(
        `select count(*) from reserve_internal.appointments where tenant_id='${f.target}' and staff_id='${f.mara}' and start_ms=${stamp} and reserve_internal.consumes_capacity(status)`,
      ),
    );
  }
  try {
    const p = await proposal(0);
    const prepared = await prepare(p);
    const before =
      sql("select count(*) from auth.users") +
      "/" +
      sql("select count(*) from reserve.memberships") +
      "/" +
      sql("select count(*) from reserve_internal.staff_members");
    const duplicates = await Promise.all([
      submit(prepared, "duplicate"),
      submit(prepared, "duplicate"),
      submit(prepared, "duplicate"),
    ]);
    const booking = identity(duplicates[0]);
    assert(
      duplicates.every(
        (r) =>
          r.ok &&
          r.confirmation.reference === duplicates[0].confirmation.reference,
      ),
    );
    assert.equal(count(p.start), 1);
    const row = JSON.parse(
      sql(
        `select to_jsonb(a)::text from reserve_internal.appointments a where id='${booking}'`,
      ),
    );
    assert.equal(row.actor_user_id, null);
    assert.equal(row.booking_source, "PUBLIC_BOOKING");
    assert.equal(row.origin_principal_id, prepared.actor);
    const counts =
      sql(`select (select count(*) from reserve_internal.booking_people_context where appointment_id='${booking}' and booker_customer_id=primary_customer_id and relationship_claim is null),
  (select count(*) from reserve_internal.booking_answers where appointment_id='${booking}'),(select count(*) from reserve_internal.booking_consent_evidence where appointment_id='${booking}'),
  (select count(*) from reserve_internal.appointment_outbox where appointment_id='${booking}' and processing_state='PENDING'),(select count(*) from reserve_internal.public_booking_receipts where appointment_id='${booking}')`);
    assert.equal(counts, "1|1|3|1|1");
    assert.equal(
      sql(
        `select choice from reserve_internal.booking_consent_evidence where appointment_id='${booking}' and item_id='${ids.marketing}'`,
      ),
      "f",
    );
    assert.equal(
      sql("select count(*) from auth.users") +
        "/" +
        sql("select count(*) from reserve.memberships") +
        "/" +
        sql("select count(*) from reserve_internal.staff_members"),
      before,
    );
    assert.deepEqual(
      await writer.recover(slug, prepared.key, prepared.secret),
      duplicates[0].confirmation,
    );
    assert.equal(
      await writer.recover("parity-studio", prepared.key, prepared.secret),
      null,
    );
    assert.equal(
      await writer.recover(slug, prepared.key, randomBytes(32).toString("hex")),
      null,
    );
    assert.equal(
      (
        await writer.commit(slug, {
          ...prepared,
          request: { ...p, start: p.start + 60000 },
        })
      ).reason,
      "idempotency_conflict",
    );
    const createdSnapshot = sql(
      `select new_snapshot from reserve_internal.appointment_history where appointment_id='${booking}' and revision=1`,
    );
    assert.equal(
      JSON.parse(createdSnapshot).origin_principal_id,
      prepared.actor,
    );
    assert(!createdSnapshot.includes("ash@example.invalid"));
    const data = await ok(
      await rpc(f.token, "operator_appointment", { target: f.target, booking }),
    );
    assert.equal(data.booking_ref, duplicates[0].confirmation.reference);
    assert(
      !(
        await rpc(foreign.token, "operator_appointment", {
          target: f.target,
          booking,
        })
      ).ok,
    );
    committed(
      await mutate(f, "rescheduled", booking, 1, {
        location: null,
        service: null,
        practitioner: f.mara,
        selection: "NAMED",
        start_ms: (await proposal(1)).start,
      }),
    );
    committed(
      await mutate(f, "confirmation_changed", booking, 2, {
        new_confirmation: "CONFIRMED",
      }),
    );
    committed(
      await mutate(f, "cancelled", booking, 3, { reason: "CUSTOMER_REQUEST" }),
    );
    assert.equal(
      sql(
        `select bool_and(case when revision=1 then actor_user_id is null and actor_principal_id='${prepared.actor}' and action_source='PUBLIC_BOOKING' else actor_user_id is not null and actor_principal_id is null and action_source='ADMIN' end) from reserve_internal.appointment_history where appointment_id='${booking}'`,
      ),
      "t",
    );
    assert.equal(
      sql(
        `select previous_snapshot from reserve_internal.appointment_history where appointment_id='${booking}' and revision=2`,
      ),
      createdSnapshot,
    );
    console.log(
      "PASS public self booking, exact evidence, concurrent identical requests, protected recovery, operator read/move/confirm/cancel and actor history",
    );
    const collision = await proposal(2);
    const peers = await Promise.all([
      prepare(collision),
      prepare(collision),
      prepare(collision),
    ]);
    const scarce = await Promise.all(peers.map((s) => submit(s, "scarce")));
    assert.equal(scarce.filter((r) => r.ok).length, 1);
    assert.equal(count(collision.start), 1);
    assert(scarce.filter((r) => !r.ok).every((r) => r.reason === "stale_time"));
    const shared = await proposal(3);
    const [publicCreate, operatorCreate] = await Promise.all([
      submit(await prepare(shared), "operator race"),
      operator(f, shared.start),
    ]);
    assert.equal(Number(publicCreate.ok) + Number(operatorCreate.ok), 1);
    assert.equal(count(shared.start), 1);
    const occupied = committed(
      await operator(f, (await proposal(4)).start),
    ).appointment_id;
    const move = await proposal(7);
    const [pubMove, opMove] = await Promise.all([
      submit(await prepare(move), "operator move race"),
      mutate(f, "rescheduled", occupied, 1, {
        location: null,
        service: null,
        start_ms: move.start,
        practitioner: f.mara,
        selection: "NAMED",
      }),
    ]);
    assert.equal(Number(pubMove.ok) + Number(opMove.ok), 1);
    assert.equal(count(move.start), 1);
    const cancel = await proposal(8),
      cancelled = committed(await operator(f, cancel.start)).appointment_id;
    const [afterCancel, cancellation] = await Promise.all([
      submit(await prepare(cancel), "operator cancel race"),
      mutate(f, "cancelled", cancelled, 1, { reason: "CUSTOMER_REQUEST" }),
    ]);
    assert(cancellation.ok);
    assert.equal(count(cancel.start), Number(afterCancel.ok));
    const automatic = await proposal(9, true);
    const first = committed(await operator(f, automatic.start));
    assert(first.appointment_id);
    // Choose a reviewed interval where both practitioners normally work, then occupy the named one.
    const noon = Date.parse(dateAt(10) + "T10:00:00+02:00");
    const last = { ...(await proposal(10, true)), start: noon };
    committed(await operator(f, noon));
    const [a, b] = await Promise.all([
      submit(await prepare(last), "no preference"),
      submit(await prepare(last), "no preference"),
    ]);
    assert.equal(Number(a.ok) + Number(b.ok), 1);
    const hidden = a.ok ? a : b;
    assert.equal(hidden.confirmation.staff, "No preference");
    assert.equal(
      sql(
        `select staff_id from reserve_internal.appointments where id='${identity(hidden)}'`,
      ),
      f.hidden,
    );
    assert(!JSON.stringify(hidden.confirmation).includes(f.hidden));
    const hiddenOnly = {
      ...(await proposal(14, true)),
      start: Date.parse(dateAt(14) + "T12:00:00+02:00"),
    };
    const independent = await Promise.all([
      submit(await prepare(await proposal(11)), "independent"),
      submit(await prepare(hiddenOnly), "independent"),
    ]);
    assert(independent.every((x) => x.ok));
    assert.equal(
      sql(
        `select count(distinct staff_id) from reserve_internal.appointments where id in ('${identity(independent[0])}','${identity(independent[1])}')`,
      ),
      "2",
    );
    console.log(
      "PASS scarce named and last No Preference allocations, hidden assignment, mixed public/operator create, move, cancel and independent times",
    );
    const badBase = await proposal(15);
    const answers = badBase.answers,
      field = (id) =>
        Object.keys(answers).find((k) => k.startsWith("item_" + id));
    const mutations = [
      { ...badBase, actor_user_id: randomUUID() },
      { ...badBase, people: { ...badBase.people, customer: randomUUID() } },
      { ...badBase, people: { ...badBase.people, mode: "other" } },
      { ...badBase, people: { ...badBase.people, first: "Ash\nClay" } },
      { ...badBase, people: { ...badBase.people, email: "invalid" } },
      { ...badBase, answers: { ...answers, [field(ids.terms)]: false } },
      {
        ...badBase,
        answers: Object.fromEntries(
          Object.entries(answers).filter(([k]) => k !== field(ids.material)),
        ),
      },
      {
        ...badBase,
        answers: { ...answers, ["item_" + randomUUID() + "_1"]: true },
      },
      { ...badBase, answers: { ...answers, [field(ids.material)]: "invalid" } },
      { ...badBase, date: dateAt(16) },
      { ...badBase, terms: { ...badBase.terms, minutes: 20 } },
      { ...badBase, requirements: { ...badBase.requirements, items: [] } },
    ];
    const state = snapshot(operating);
    for (const invalid of mutations)
      assert(!(await writer.commit(slug, await prepare(invalid))).ok);
    for (const prop of ["service", "location", "staff"])
      await assert.rejects(prepare({ ...badBase, [prop]: randomUUID() }));
    const untrusted = await prepare(badBase);
    assert(
      !(await writer.commit(slug, { ...untrusted, actor: randomUUID() })).ok,
    );
    assert(
      !(
        await writer.commit(slug, {
          ...untrusted,
          ticket: { ...untrusted.ticket, deadline: 0 },
        })
      ).ok,
    );
    const setClock = (expression) =>
      sql(
        "create or replace function reserve_sample.submission_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select " +
          expression +
          "$$",
      );
    setClock("clock_timestamp()+interval '25 hours'");
    try {
      assert.equal(
        (await writer.commit(slug, untrusted)).reason,
        "authority_unavailable",
      );
      assert.equal(
        await writer.recover(slug, prepared.key, prepared.secret),
        null,
      );
      assert.equal(
        (await writer.commit(slug, prepared)).reason,
        "authority_unavailable",
      );
    } finally {
      setClock("clock_timestamp()");
    }
    assert.equal(snapshot(operating), state);
    for (const role of [
      "anon",
      "authenticated",
      "reserve_sample_commit_transport",
    ]) {
      assert.equal(
        sql(
          `select bool_or(has_any_column_privilege('${role}',c.oid,'select,insert,update')) from pg_class c where c.relnamespace='reserve_internal'::regnamespace and c.relname in ('customers','booking_people_context','public_booking_principals','public_booking_receipts','appointments')`,
        ),
        "f",
      );
    }
    assert.equal(
      sql(
        "select has_function_privilege('anon','reserve_sample.commit_booking(text,uuid,uuid,text,jsonb,jsonb)','execute') or has_function_privilege('reserve_sample_commit_transport','reserve_internal.resolve_booking_assignment(uuid,uuid,uuid,bigint,text,uuid,uuid)','execute')",
      ),
      "f",
    );
    const both = await proposal(16);
    delete both.answers[field(ids.marketing)];
    const omitted = identity(await submit(await prepare(both)));
    assert.equal(
      sql(
        `select count(*) from reserve_internal.booking_consent_evidence where appointment_id='${omitted}' and item_id='${ids.marketing}'`,
      ),
      "0",
    );
    assert.equal(
      sql(
        `select count(distinct customer_id) from reserve_internal.booking_participants where appointment_id in ('${booking}','${omitted}')`,
      ),
      "2",
    );
    for (let sample = 0; sample < 5; sample++) {
      for (const full of [false, true]) {
        const candidate = await proposal(22);
        const marketing = Object.keys(candidate.answers).find((k) =>
          k.startsWith("item_" + ids.marketing),
        );
        if (full)
          candidate.answers["item_" + ids.notes + "_1"] =
            "Practise a studio technique";
        else delete candidate.answers[marketing];
        const result = await submit(
          await prepare(candidate),
          full ? "full evidence" : "required evidence",
        );
        committed(
          await mutate(f, "cancelled", identity(result), 1, {
            reason: "CUSTOMER_REQUEST",
          }),
        );
      }
    }
    console.log(
      "PASS private transaction validation, role boundaries, omitted versus declined marketing and distinct unverified identities",
    );
    sql(
      "create or replace function reserve_sample.fail_commit_stage() returns trigger language plpgsql set search_path='' as $$begin raise exception 'synthetic failure'; end$$",
    );
    for (const table of durable.filter(
      (t) => t !== "public_booking_principals",
    )) {
      const prep = await prepare(await proposal(17));
      const beforeFailure = snapshot(operating);
      sql(
        `create trigger fail_stage before insert on reserve_internal.${table} for each row execute function reserve_sample.fail_commit_stage()`,
      );
      try {
        assert.equal(
          (await writer.commit(slug, prep)).reason,
          "transaction_failed",
        );
        assert.equal(snapshot(operating), beforeFailure);
      } finally {
        sql("drop trigger fail_stage on reserve_internal." + table);
      }
      const retry = identity(await submit(prep, "fault retry"));
      committed(
        await mutate(f, "cancelled", retry, 1, { reason: "CUSTOMER_REQUEST" }),
      );
    }
    console.log(
      "PASS 10 injected insertion failures, whole-row rollback and same-key successful retries",
    );
    await raceChanges({ f, ids, prepare, submit, proposal, writer });
    // Two independent synthetic businesses using the same seven-field Account contract.
    const g = await configureHours(foreign, "parity-studio");
    seedForm(g);
    sql(`begin;update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id in ('${f.target}','${g.target}');
    create or replace function reserve_internal.account_publish_entitlement(target uuid)
    returns table(business_id uuid,product text,capability text,basis text,valid_from timestamptz,expires_at timestamptz,revoked_at timestamptz)
    language sql stable security invoker set search_path='' as $$select target,'reserve'::text,'publish'::text,'free_pilot'::text,'2020-01-01'::timestamptz,'2099-01-01'::timestamptz,null::timestamptz where target in ('${f.target}'::uuid,'${g.target}'::uuid)$$;commit`);
    try {
      const pa = await prepare(await proposal(21)),
        pb = await prepare(
          await proposal(21, false, g, "parity-studio"),
          "parity-studio",
        );
      const results = await Promise.all([
        submit(pa, "two tenants"),
        submit(pb, "two tenants", "parity-studio"),
      ]);
      assert(results.every((x) => x.ok));
      assert.equal(
        sql(
          `select count(distinct tenant_id) from reserve_internal.appointments where id in ('${identity(results[0])}','${identity(results[1])}')`,
        ),
        "2",
      );
    } finally {
      sql(`delete from reserve_sample.publication where tenant_id='${g.target}';
      create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select client='${f.client.client_id}'::uuid$$`);
      decision(f.target);
      f.version = approve(f.target);
    }
    console.log("PASS independent Tenant commitments and private isolation");
    assert(!relations().some((t) => t.endsWith(".booking_holds")));
    console.log("Public commitment samples", JSON.stringify(metrics));
  } finally {
    await reader.close();
    await writer.close();
  }
}
