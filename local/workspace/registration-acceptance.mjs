import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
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
  sql,
  authorize,
  newUser,
  withdrawClient,
  approveClient,
  uuid,
  createBusiness,
} from "../practitioner-schedules/fixture.mjs";

await withEngine(async (f) =>
  fixedCommitClock(async () => {
    const txn = (s) =>
      sql("begin isolation level serializable;" + s + ";commit");
    const { target, token, owner, service, location } = f,
      practitioner = await f.add();
    const p = {
      given_name: "  Ame\u0301lie  ",
      surname: " Vale ",
      email: " FAMILY@EXAMPLE.INVALID ",
      telephone: "+27 (82) 123-4567",
    };
    const normalized = {
      given_name: "Amélie",
      surname: "Vale",
      email: "family@example.invalid",
      telephone: "+27821234567",
    };
    const call = async (name, args, who = token) => {
      for (let retries = 0; ; retries++) {
        const r = await rpc(who, name, { target, ...args }),
          v = await r.json();
        if (["40001", "40P01"].includes(v.code) && retries < 3) continue;
        return { status: r.status, v, retries };
      }
    };
    const good = (r) => (assert.equal(r.status, 200, JSON.stringify(r.v)), r.v);
    const denied = (r, msg) => (
      assert.ok(r.status >= 400, JSON.stringify(r)),
      assert.equal(r.v.message, msg)
    );
    const preview = (key, profile = p, who = token, rest = {}) =>
      call(
        "review_registration",
        { request_key: key, profile, after_id: null, ...rest },
        who,
      );
    const persist = (key, profile, review, who = token) =>
      call("register_customer", { request_key: key, profile, review }, who);
    const lookup = (key, review, who = token, rest = {}) =>
      call("registration_receipt", { request_key: key, review, ...rest }, who);
    async function register(profile, who = token) {
      const key = randomUUID(),
        offer = good(await preview(key, profile, who));
      return good(await persist(key, offer.profile, offer.review, who));
    }
    const counts = () =>
      ["customers", "customer_profiles", "customer_registrations"].map((t) =>
        Number(
          sql(
            `select count(*) from reserve_internal.${t} where tenant_id='${target}'`,
          ),
        ),
      );
    const baseline = counts(),
      key = randomUUID(),
      offer = good(await preview(key)),
      stamp = offer.review;
    assert.deepEqual(offer.profile, normalized);
    assert.deepEqual(
      good(
        await preview(key, {
          ...p,
          given_name: "\u00a0Ame\u0301lie\u2003",
          email: "\u00a0FAMILY@EXAMPLE.INVALID\u00a0",
        }),
      ).profile,
      normalized,
    );
    denied(
      await preview(key, { ...p, email: "bad\u00a0address@example.invalid" }),
      "invalid_profile",
    );
    assert.deepEqual(offer.matches, []);
    assert.deepEqual(good(await lookup(key, stamp)), { recorded: false });
    for (const profile of [
      { ...p, given_name: " " },
      { ...p, surname: "x".repeat(81) },
      { ...p, email: "a@b" },
      { ...p, telephone: "12345" },
      { ...p, given_name: "A\nB" },
      { ...p, extra: 1 },
      { ...p, telephone: "--" },
      { ...p, email: "x".repeat(3000) },
    ])
      denied(await preview(key, profile), "invalid_profile");
    for (const table of [
      "customers",
      "customer_profiles",
      "customer_registrations",
    ]) {
      sql(`create function reserve_internal.reg_abort() returns trigger language plpgsql as $$begin raise exception 'synthetic failure'; end$$;
      create trigger reg_abort before insert on reserve_internal.${table} for each row when(new.tenant_id='${target}') execute function reserve_internal.reg_abort()`);
      try {
        assert.ok((await persist(key, p, stamp)).status >= 400);
        assert.deepEqual(counts(), baseline);
        assert.deepEqual(good(await lookup(key, stamp)), { recorded: false });
      } finally {
        sql(
          `drop trigger reg_abort on reserve_internal.${table};drop function reserve_internal.reg_abort()`,
        );
      }
    }
    const pair = await Promise.all([
        persist(key, p, stamp),
        persist(key, normalized, stamp),
      ]),
      receipt = good(pair[0]);
    assert.deepEqual(good(pair[1]), receipt);
    assert.deepEqual(
      counts(),
      baseline.map((n) => n + 1),
    );
    assert.deepEqual(Object.keys(receipt).sort(), [
      "customer_id",
      "registered_at",
      "request_key",
    ]);
    assert.deepEqual(good(await lookup(key, stamp)), receipt);
    assert.equal(
      sql(
        `select actor_user_id='${owner.id}' and actor_membership_id=(select id from reserve.memberships where tenant_id='${target}' and user_id='${owner.id}') from reserve_internal.customer_registrations where customer_id='${receipt.customer_id}'`,
      ),
      "t",
    );
    const changed = { ...p, surname: "Lake" };
    denied(await persist(key, changed, stamp), "registration_conflict");
    denied(
      await persist(key, changed, good(await preview(key, changed)).review),
      "registration_conflict",
    );
    const exact = good(await preview(randomUUID())).matches[0];
    assert.deepEqual(exact, {
      id: receipt.customer_id,
      label: "Amélie Vale",
      phone_suffix: "4567",
      name_match: true,
      email_match: true,
      phone_match: true,
    });
    for (const [profile, reasons] of [
      [{ ...p, email: null, telephone: null }, [true, false, false]],
      [{ ...changed, email: null }, [false, false, true]],
      [{ ...changed, telephone: null }, [false, true, false]],
    ]) {
      const m = good(await preview(randomUUID(), profile)).matches[0];
      assert.deepEqual([m.name_match, m.email_match, m.phone_match], reasons);
    }
    const distinct = await Promise.all([register(p), register(p)]);
    assert.equal(
      new Set([receipt, ...distinct].map((r) => r.customer_id)).size,
      3,
    );
    const walk = await register({ ...p, email: null, telephone: null });
    assert.notEqual(walk.customer_id, receipt.customer_id);
    for (const role of ["anon", "authenticated", "service_role"]) {
      for (const fn of [
        "registration_profile(jsonb)",
        "registration_stamp(uuid,uuid,jsonb)",
        "new_unverified_customer(uuid,text,text,text,text)",
      ]) {
        assert.equal(
          sql(
            `select has_function_privilege('${role}','reserve_internal.${fn}','execute')`,
          ),
          "f",
        );
      }
      for (const table of [
        "customers",
        "customer_profiles",
        "customer_registrations",
      ]) {
        assert.equal(
          sql(
            `select has_any_column_privilege('${role}','reserve_internal.${table}','insert,update') or has_table_privilege('${role}','reserve_internal.${table}','delete')`,
          ),
          "f",
        );
      }
      if (role !== "authenticated")
        assert.equal(
          sql(
            `select has_function_privilege('${role}','public.reserve_register_customer(uuid,uuid,jsonb,text)','execute')`,
          ),
          "f",
        );
    }
    const user = await newUser(),
      peer = await authorize(f.client, user.token),
      membership = randomUUID(),
      custom = randomUUID();
    txn(`insert into reserve.users(id) values('${user.id}') on conflict do nothing;
    insert into reserve.memberships(id,tenant_id,user_id,status) values('${membership}','${target}','${user.id}','ACTIVE');
    insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${target}','CUSTOM','registrar','Registrar')`);
    const assign = (role) =>
      txn(
        `delete from reserve.membership_roles where membership_id='${membership}';insert into reserve.membership_roles values('${membership}','${role}')`,
      );
    for (const n of [1, 2, 3, 4]) {
      assign("10000000-0000-4000-8000-00000000000" + n);
      if (n === 4) denied(await preview(key, p, peer), "unauthorized");
      else assert.ok((await register(p, peer)).customer_id);
    }
    assign(custom);
    const caps = (rights) =>
      txn(
        `delete from reserve.role_permissions where role_id='${custom}'; insert into reserve.role_permissions values ${rights.map((c) => `('${custom}','${c}')`).join(",")}`,
      );
    caps(["customers.create"]);
    denied(await preview(key, p, peer), "unauthorized");
    caps([
      "tenant.read",
      "appointments.create",
      "customers.read_assigned",
      "customers.update",
    ]);
    denied(await preview(key, p, peer), "unauthorized");
    caps(["tenant.read", "customers.create", "customers.read_assigned"]);
    const privateKey = randomUUID(),
      blind = good(await preview(privateKey, p, peer));
    assert.equal(blind.matches, null);
    const regOnly = good(await persist(privateKey, p, blind.review, peer));
    const assignment = {
      service,
      location,
      practitioner,
      start_ms: at(4),
      customer: regOnly.customer_id,
    };
    denied(await call("creation_review", assignment, peer), "unauthorized");
    assert.deepEqual(good(await lookup(key, stamp, peer)), { recorded: false });
    caps(["tenant.read"]);
    denied(await lookup(privateKey, blind.review, peer), "unauthorized");
    const foreign = (await createBusiness(token, "UTC")).target;
    txn(`update reserve.tenants set status='ACTIVE' where id='${foreign}'`);
    assert.deepEqual(
      good(await preview(key, p, token, { target: foreign })).matches,
      [],
    );
    denied(await preview(key, p, peer, { target: foreign }), "unauthorized");
    assert.deepEqual(
      good(await lookup(key, stamp, token, { target: foreign })),
      { recorded: false },
    );
    const otherKey = randomUUID(),
      foreignOffer = good(
        await preview(otherKey, p, token, { target: foreign }),
      );
    const foreignCustomer = good(
      await call("register_customer", {
        target: foreign,
        request_key: otherKey,
        review: foreignOffer.review,
        profile: p,
      }),
    );
    denied(
      await call("creation_review", {
        ...assignment,
        customer: foreignCustomer.customer_id,
      }),
      "subject_unavailable",
    );
    const revoked = await authorize(f.client, owner.token);
    const session = uuid(
      JSON.parse(Buffer.from(revoked.split(".")[1], "base64url")).session_id,
    );
    assert.equal(
      sql(
        `delete from auth.sessions where id='${session}' and user_id='${owner.id}' and oauth_client_id='${f.client.client_id}' returning id`,
      ),
      session,
    );
    denied(await lookup(key, stamp, revoked), "unauthorized");
    withdrawClient(f.client);
    try {
      denied(await lookup(key, stamp), "unauthorized");
      denied(await persist(key, p, stamp), "unauthorized");
    } finally {
      approveClient(f.client);
    }
    const booking = async (args) => {
      const reviewed = good(await call("creation_review", args));
      return good(
        await call("commit_creation", {
          ...args,
          review: reviewed.review,
          request_key: randomUUID(),
          receipt_only: false,
        }),
      );
    };
    const full = { ...assignment, customer: receipt.customer_id },
      first = await booking(full);
    denied(
      await call("creation_review", { ...full, customer: walk.customer_id }),
      "capacity_conflict",
    );
    assert.equal(
      good(await lookup(key, stamp)).customer_id,
      receipt.customer_id,
    );
    const retryVisit = await booking({
      ...full,
      start_ms: at(5),
      customer: walk.customer_id,
    });
    assert.equal(
      records(target).booking_participants.find(
        (i) => i.appointment_id === retryVisit.appointment_id,
      ).customer_id,
      walk.customer_id,
    );
    for (const [i, state] of [
      "CHECKED_IN",
      "IN_PROGRESS",
      "COMPLETED",
    ].entries())
      assert.ok(
        (await f.change(f.status(first.appointment_id, i + 1, state))).ok,
      );
    const detail = good(
      await call("appointment_detail", {
        booking: first.appointment_id,
        after_revision: null,
        expected_revision: null,
      }),
    );
    assert.equal(detail.participant, normalized.given_name);
    assert.equal(detail.status, "COMPLETED");
    assert.equal(detail.revision, 4);
    const item = randomUUID();
    sql(`begin;insert into reserve_internal.booking_form_items(tenant_id,id,family) values('${target}','${item}','policy');
   insert into reserve_internal.booking_form_revisions(tenant_id,item_id,family,revision,service_id,kind,wording,required) values('${target}','${item}','policy',1,'${service}','required_consent','Synthetic',true);
   update reserve_internal.booking_form_items set published_revision=1 where id='${item}';commit`);
    denied(
      await call("creation_review", { ...full, start_ms: at(6) }),
      "evidence_required",
    );
    sql(
      `update reserve_internal.booking_form_items set archived=true where id='${item}'`,
    );
    console.log(
      "PASS real registration, tenant and role authority, protected matches, competing decisions, three rollback boundaries, receipt recovery, retained Customer through capacity/evidence rejection and booking lifecycle",
    );
    const samples = new Map();
    for (let i = 0; i < 32; i++) {
      const measure = async (name, fn) => {
        const t = performance.now(),
          r = await fn(),
          ms = performance.now() - t;
        if (i >= 2) {
          if (!samples.has(name)) samples.set(name, []);
          samples.get(name).push({ ms, retries: r.retries });
        }
        return good(r);
      };
      const rk = randomUUID(),
        profile = { ...normalized, surname: "Synthetic " + i };
      await measure("lookup", () =>
        call("creation_customers", { search: "Amélie Vale", after_id: null }),
      );
      const v = await measure("possible_matches", () => preview(rk, profile)),
        reg = await measure("registration", () =>
          persist(rk, profile, v.review),
        );
      assert.deepEqual(
        await measure("recovery", () => lookup(rk, v.review)),
        reg,
      );
      await measure("booking_entry", () =>
        call("creation_choices", {
          service: null,
          location: null,
          after_id: null,
        }),
      );
      const args = { ...full, customer: reg.customer_id, start_ms: at(10 + i) },
        o = good(await call("creation_review", args));
      await measure("booking_commit", () =>
        call("commit_creation", {
          ...args,
          request_key: randomUUID(),
          review: o.review,
          receipt_only: false,
        }),
      );
    }
    for (const [name, values] of samples) {
      const times = values.map((v) => v.ms).sort((a, b) => a - b);
      console.log(
        "Registration benchmark",
        JSON.stringify({
          name,
          n: 30,
          warmups: 2,
          median: (times[14] + times[15]) / 2,
          p95: times[28],
          max: times[29],
          timeouts: 0,
          retries: values.reduce((n, v) => n + v.retries, 0),
        }),
      );
    }
  }),
);
