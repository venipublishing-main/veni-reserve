import { withdrawDuringCommit } from "./assisted-fence.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { performance } from "node:perf_hooks";
import {
  withEngine,
  fixedCommitClock,
  at,
  records,
} from "../practitioner-schedules/engine-fixture.mjs";
import {
  rpc,
  sql as runSql,
  newUser,
  authorize,
} from "../practitioner-schedules/fixture.mjs";

const sql = (statement) =>
  runSql("begin isolation level serializable;" + statement + ";commit");

await withEngine((f) =>
  fixedCommitClock(async () => {
    const { target, service, location, customer, token } = f,
      practitioner = await f.add();
    const scope = { target, customer, service, location },
      assignment = { ...scope, practitioner, start_ms: at(2) };
    const query = async (name, args, who = token) => {
      for (let retries = 0; retries < 4; retries++) {
        const r = await rpc(who, name, args),
          v = await r.json();
        if (!["40001", "40P01"].includes(v.code))
          return { ok: r.ok, v, retries };
      }
      throw Error("Transaction retries exhausted");
    };
    const pass = ({ ok, v }) => (assert.ok(ok, JSON.stringify(v)), v);
    const deny = ({ ok, v }, reason) => (
      assert.equal(ok, false),
      assert.equal(v.message, reason)
    );
    const form = async () => pass(await query("creation_requirements", scope));
    const id = randomUUID(),
      terms = randomUUID(),
      privacy = randomUUID();
    const publish = (
      item,
      family,
      kind,
      wording,
      required,
      rules = {},
    ) => `insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible)
 values('${target}','${item}','${family}',true);
 insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,service_id,kind,wording,required,rules)
 values('${target}','${item}',1,'${family}','${service}','${kind}','${wording}',${required},'${JSON.stringify(rules)}');
 update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${target}' and id='${item}';`;
    const where = `where tenant_id='${target}'`;
    sql(`insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${target}','${customer}','Sky','Test');
 insert into reserve_internal.booking_form_settings values('${target}',false,'email');`);
    assert.equal((await form()).items.length, 0);
    const bare = pass(await query("creation_review", assignment));
    const legacy = {
      ...assignment,
      request_key: randomUUID(),
      review: bare.review,
      receipt_only: false,
    };
    pass(await query("commit_creation", legacy));
    const optionalOnly = randomUUID();
    sql(
      publish(optionalOnly, "question", "yes_no", "Optional assistance", false),
    );
    assert.equal((await form()).items.length, 1);
    sql(`delete from reserve_internal.booking_form_settings ${where}`);
    assert.deepEqual((await form()).items, []);
    pass(await query("creation_review", { ...assignment, start_ms: at(3) }));
    sql(`update reserve_internal.booking_form_items set archived=true ${where} and id='${optionalOnly}';
      insert into reserve_internal.booking_form_settings values('${target}',false,'email')`);
    sql(
      publish(id, "question", "single_choice", "Choose a colour", true, {
        options: [{ id: "red", label: "Red" }],
      }) +
        publish(terms, "policy", "booking_terms", "Synthetic terms", true) +
        publish(
          privacy,
          "policy",
          "privacy_notice",
          "Synthetic optional notice",
          false,
        ),
    );
    deny(await query("creation_requirements", scope), "evidence_required");
    const enable = `insert into reserve_internal.assisted_capture_policy select '${target}',purpose,channel
 from unnest(array['booking_terms','privacy_notice']) purpose cross join unnest(array['telephone','in_person']) channel`;
    sql(enable);
    const definition = await form(),
      responses = [
        [id, "red"],
        [terms, true],
        [privacy, false],
      ].map(([item, value]) => ({ key: "item_" + item + "_1", value }));
    const capture = {
      channel: "telephone",
      version: definition.version,
      destination: "sky@example.invalid",
      responses,
    };
    const args = { ...assignment, start_ms: at(3) },
      review = (c = capture, a = args, who = token) =>
        query("review_booking", { ...a, capture: c }, who);
    const kinds = [
      ["short_text", { maxLength: 4 }, "Late", "Oversize"],
      ["long_text", { maxLength: 20 }, "Call on arrival", "x".repeat(21)],
      [
        "multiple_choice",
        { options: [{ id: "blue", label: "Blue" }], maxSelections: 1 },
        ["blue"],
        ["blue", "blue"],
      ],
      ["yes_no", {}, false, "no"],
      ["number", { min: 0, max: 5 }, 4.5, 6],
      [
        "date",
        { min: "2026-11-01", max: "2026-11-30" },
        "2026-11-10",
        "2026-11-31",
      ],
      ["acknowledgement", {}, false, "false"],
    ].map(([kind, rules, valid, invalid]) => ({
      item: randomUUID(),
      kind,
      rules,
      valid,
      invalid,
    }));
    const marketing = randomUUID();
    sql(
      kinds
        .map((t) =>
          publish(
            t.item,
            "question",
            t.kind,
            "Synthetic " + t.kind,
            false,
            t.rules,
          ),
        )
        .join("") +
        publish(marketing, "policy", "marketing", "Optional marketing", false),
    );
    const extended = await form();
    assert.ok(!extended.items.some((i) => i.id === marketing));
    const all = kinds.map((t) => ({
      key: "item_" + t.item + "_1",
      value: t.valid,
    }));
    const withResponses = (extra) =>
      review({
        ...capture,
        version: extended.version,
        responses: [...responses, ...extra],
      });
    pass(await withResponses(all));
    for (const [i, t] of kinds.entries())
      deny(
        await withResponses([{ ...all[i], value: t.invalid }]),
        "invalid_input",
      );
    sql(
      `update reserve_internal.booking_form_items set archived=true ${where} and id in (${kinds.map((t) => "'" + t.item + "'").join(",")})`,
    );
    const malformed = randomUUID();
    sql(
      publish(
        malformed,
        "question",
        "short_text",
        "Malformed synthetic definition",
        false,
        { extra: "private" },
      ),
    );
    deny(await query("creation_requirements", scope), "evidence_required");
    sql(
      `update reserve_internal.booking_form_items set archived=true ${where} and id='${malformed}'`,
    );
    const d = {
      ...args,
      request_key: randomUUID(),
      review: pass(await review()).review,
      capture,
      receipt_only: false,
    };
    const commit = (delta = {}) =>
      query("commit_assisted_creation", { ...d, ...delta });
    assert.match(d.review, /^3[.]\d+([.][a-f0-9]{64}){3}$/);
    for (const change of [
      { channel: "web" },
      { destination: "" },
      { responses: [] },
      { responses: [...responses, responses[0]] },
      {
        responses: [{ ...responses[0], value: "blue" }, ...responses.slice(1)],
      },
      { responses: [responses[0], { ...responses[1], value: false }] },
      { responses: [{ ...responses[0], value: 1 }, ...responses.slice(1)] },
      { responses: [...responses, { key: randomUUID(), value: true }] },
    ])
      deny(await review({ ...capture, ...change }), "invalid_input");
    deny(await query("creation_review", args), "evidence_required");
    deny(
      await query("creation_requirements", {
        ...scope,
        customer: randomUUID(),
      }),
      "subject_unavailable",
    );
    deny(
      await query("creation_requirements", { ...scope, target: randomUUID() }),
      "unauthorized",
    );
    for (const field of ["service", "location"])
      deny(
        await query("creation_requirements", {
          ...scope,
          [field]: randomUUID(),
        }),
        "subject_unavailable",
      );
    const user = await newUser(),
      peer = await authorize(f.client, user.token),
      member = randomUUID(),
      role = randomUUID();
    sql(`insert into reserve.users(id) values('${user.id}') on conflict do nothing;
 insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
 insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${target}','CUSTOM','assisted','Assisted');
 insert into reserve.membership_roles values('${member}','${role}');`);
    const rights = [
      "tenant.read",
      "appointments.create",
      "customers.read_all",
      "services.read",
      "staff.read",
      "availability.read_all",
      "booking_forms.read",
      "booking_answers.record",
      "booking_policies.record",
    ];
    for (const missing of [...rights.slice(-3), null]) {
      sql(
        `delete from reserve.role_permissions where role_id='${role}';insert into reserve.role_permissions values ` +
          rights
            .filter((code) => code !== missing)
            .map((code) => `('${role}','${code}')`)
            .join(","),
      );
      const result = await query("creation_requirements", scope, peer);
      if (missing)
        deny(
          result,
          missing === "booking_forms.read"
            ? "unauthorized"
            : "evidence_required",
        );
      else pass(result);
    }
    for (const roleNo of [1, 2, 3, 4]) {
      sql(
        `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','10000000-0000-4000-8000-00000000000${roleNo}')`,
      );
      const result = await query("creation_requirements", scope, peer);
      if (roleNo === 4) deny(result, "unauthorized");
      else pass(result);
    }
    for (const helper of [
      "check_capture",
      "write_reviewed_booking",
      "capture_proof",
      "assisted_mac",
      "validate_booking_answers",
    ]) {
      assert.equal(
        sql(
          `select bool_or(has_function_privilege('authenticated',oid,'execute') or has_function_privilege('anon',oid,'execute')) from pg_proc where pronamespace='reserve_internal'::regnamespace and proname='${helper}'`,
        ),
        "f",
      );
    }
    for (const rel of [
      "booking_answers",
      "booking_consent_evidence",
      "booking_people_context",
      "assisted_capture_policy",
    ])
      assert.equal(
        sql(
          `select has_table_privilege('authenticated','reserve_internal.${rel}','select,insert,update,delete')`,
        ),
        "f",
      );
    for (const [set, undo, msg] of [
      [
        `update reserve_internal.booking_form_items set customer_visible=false ${where} and id='${id}'`,
        `update reserve_internal.booking_form_items set customer_visible=true ${where} and id='${id}'`,
        "evidence_required",
      ],
      [
        `delete from reserve_internal.assisted_capture_policy ${where}`,
        enable,
        "evidence_required",
      ],
      [
        `update reserve_internal.booking_form_items set archived=true ${where} and id='${terms}'`,
        `update reserve_internal.booking_form_items set archived=false ${where} and id='${terms}'`,
        "offer_changed",
      ],
      [
        `update reserve_internal.booking_form_items set published_revision=null ${where} and id='${terms}'`,
        `update reserve_internal.booking_form_items set published_revision=1 ${where} and id='${terms}'`,
        "offer_changed",
      ],
    ]) {
      sql(set);
      try {
        deny(await commit(), msg);
      } finally {
        sql(undo);
      }
    }
    sql(`insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,kind,wording,required,service_id)
   values('${target}','${terms}',2,'policy','booking_terms','New optional wording',false,'${service}');
   update reserve_internal.booking_form_items set published_revision=2 ${where} and id='${terms}'`);
    deny(await commit(), "offer_changed");
    sql(
      `update reserve_internal.booking_form_items set published_revision=1 ${where} and id='${terms}'`,
    );
    for (const [revision, serviceScope, locationScope] of [
      [3, f.services[1].id, null],
      [4, service, f.locations[1].id],
    ]) {
      sql(`insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,kind,wording,required,service_id,location_id)
     values('${target}','${terms}',${revision},'policy','booking_terms','Synthetic terms',true,'${serviceScope}',${locationScope ? "'" + locationScope + "'" : "null"});
     update reserve_internal.booking_form_items set published_revision=${revision} ${where} and id='${terms}'`);
      deny(await commit(), "offer_changed");
    }
    sql(
      `update reserve_internal.booking_form_items set published_revision=1 ${where} and id='${terms}'`,
    );
    await withdrawDuringCommit({ target, commit, sql });
    sql(enable + " on conflict do nothing");
    const snapshot = () => [
      records(target),
      ...[
        "booking_people_context",
        "booking_answers",
        "booking_consent_evidence",
      ].map((t) =>
        sql(
          `select coalesce(jsonb_agg(to_jsonb(x) order by to_jsonb(x)::text),'[]') from reserve_internal.${t} x ${where}`,
        ),
      ),
    ];
    const before = snapshot();
    for (const rel of [
      "booking_people_context",
      "booking_answers",
      "booking_consent_evidence",
    ]) {
      sql(`create function reserve_internal.abort_assisted() returns trigger language plpgsql as $$begin raise exception 'fixture';end$$;
   create trigger injected_failure before insert on reserve_internal.${rel} for each row when(new.tenant_id='${target}') execute function reserve_internal.abort_assisted()`);
      try {
        deny(await commit(), "transaction_unavailable");
        assert.deepEqual(snapshot(), before);
      } finally {
        sql(
          `drop trigger injected_failure on reserve_internal.${rel}; drop function reserve_internal.abort_assisted()`,
        );
      }
    }
    assert.deepEqual(
      pass(await commit({ capture: null, receipt_only: true })),
      { recorded: false },
    );
    deny(await commit({ capture: null }), "offer_still_current");
    deny(
      await commit({
        capture: null,
        review: d.review.replace(/^3[.]\d+/, "3.1"),
      }),
      "invalid_input",
    );
    const [first, twin] = await Promise.all([commit(), commit()]);
    const receipt = pass(first);
    assert.deepEqual(pass(twin), receipt);
    assert.deepEqual(
      pass(await commit({ capture: null, receipt_only: true })),
      receipt,
    );
    for (const delta of [
      { destination: "else@example.invalid" },
      { channel: "in_person" },
      { responses: responses.slice(0, 2) },
    ])
      deny(
        await commit({ capture: { ...capture, ...delta } }),
        "idempotency_conflict",
      );
    const rec = receipt.appointment_id;
    assert.equal(
      sql(
        `select recording_user_id='${f.owner.id}' and primary_customer_id=booker_customer_id and primary_customer_id='${customer}' and channel='telephone' and destination='sky@example.invalid' from reserve_internal.booking_people_context where appointment_id='${rec}'`,
      ),
      "t",
    );
    assert.equal(
      sql(
        `select choice from reserve_internal.booking_consent_evidence where appointment_id='${rec}' and item_id='${privacy}'`,
      ),
      "f",
    );
    assert.equal(
      sql(
        `select email is null from reserve_internal.customer_profiles ${where} and customer_id='${customer}'`,
      ),
      "t",
    );
    const expiryArgs = { ...args, start_ms: at(5) },
      expiry = {
        ...d,
        ...expiryArgs,
        review: pass(await review(capture, expiryArgs)).review,
        request_key: randomUUID(),
      };
    const restoreClock = sql(
      "select pg_get_functiondef('reserve_internal.operator_commit_time()'::regprocedure)",
    );
    try {
      sql(
        "create or replace function reserve_internal.operator_commit_time() returns timestamptz language sql volatile security invoker set search_path='' as $$select reserve_internal.booking_evaluation_time()+interval '11 minutes'$$",
      );
      assert.deepEqual(
        pass(
          await query("commit_assisted_creation", { ...expiry, capture: null }),
        ),
        { expired: true },
      );
      deny(await query("commit_assisted_creation", expiry), "offer_changed");
    } finally {
      sql(restoreClock);
    }
    const moveDay = pass(
      await query("named_move_day", {
        target,
        booking: rec,
        expected: 1,
        on_date: "2026-11-04",
        destination: practitioner,
      }),
    );
    pass(
      await query("move_scheduled_appointment", {
        target,
        booking: rec,
        expected: 1,
        service,
        location,
        practitioner,
        start_ms: moveDay.starts[0],
        review: moveDay.review,
        receipt_only: false,
        request_key: randomUUID(),
      }),
    );
    const captured = snapshot().slice(1);
    for (const [n, state] of [
      "CHECKED_IN",
      "IN_PROGRESS",
      "COMPLETED",
    ].entries())
      assert.ok((await f.change(f.status(rec, n + 2, state))).ok);
    assert.deepEqual(snapshot().slice(1), captured);
    assert.deepEqual(
      pass(await query("commit_creation", { ...legacy, receipt_only: true }))
        .booking_ref,
      pass(await query("commit_creation", legacy)).booking_ref,
    );
    console.log(
      "PASS assisted authority, scope, publication, typed answers, refusals, private tables and helpers, immutable provenance, three evidence rollback points, retry, and lifecycle",
    );
    const samples = new Map();
    async function measure(name, i, fn) {
      const t = performance.now(),
        r = await fn();
      if (i >= 2) {
        if (!samples.has(name)) samples.set(name, []);
        samples.get(name).push([performance.now() - t, r.retries]);
      }
      return r;
    }
    for (let i = 0; i < 32; i++) {
      pass(
        await measure("discovery", i, () =>
          query("creation_requirements", scope),
        ),
      );
      const a = { ...args, start_ms: at(8 + i) },
        c = { ...capture, channel: "in_person" };
      const offer = pass(await measure("review", i, () => review(c, a)));
      const cmd = {
        ...a,
        capture: c,
        review: offer.review,
        request_key: randomUUID(),
        receipt_only: false,
      };
      pass(
        await measure("commit", i, () =>
          query("commit_assisted_creation", cmd),
        ),
      );
      deny(
        await measure("conflict", i, () =>
          query("commit_assisted_creation", {
            ...cmd,
            request_key: randomUUID(),
          }),
        ),
        "capacity_conflict",
      );
      pass(
        await measure("recovery", i, () =>
          query("commit_assisted_creation", {
            ...cmd,
            capture: null,
            receipt_only: true,
          }),
        ),
      );
    }
    sql(
      `update reserve_internal.booking_form_items set archived=true ${where}`,
    );
    for (let i = 0; i < 32; i++) {
      const a = { ...args, start_ms: at(8 + i, 11) },
        offer = pass(await query("creation_review", a));
      pass(
        await measure("no-evidence commit", i, () =>
          query("commit_creation", {
            ...a,
            review: offer.review,
            request_key: randomUUID(),
            receipt_only: false,
          }),
        ),
      );
    }
    for (const [scenario, values] of samples) {
      const ms = values.map((x) => x[0]).sort((a, b) => a - b);
      console.log(
        "Assisted benchmark",
        JSON.stringify({
          scenario,
          warmups: 2,
          n: ms.length,
          median: (ms[14] + ms[15]) / 2,
          p95: ms[28],
          max: ms[29],
          timeouts: 0,
          retries: values.reduce((sum, x) => sum + x[1], 0),
        }),
      );
    }
  }),
);
