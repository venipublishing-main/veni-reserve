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
  createBusiness,
  withdrawClient,
  approveClient,
  uuid,
} from "../practitioner-schedules/fixture.mjs";
await withEngine(async (f) =>
  fixedCommitClock(async () => {
    const { target, token, owner, service, location } = f,
      practitioner = await f.add();
    const txn = (s) =>
      sql("begin isolation level serializable;" + s + ";commit");
    async function call(name, args, who = token) {
      for (let retries = 0; ; retries++) {
        const r = await rpc(who, name, { target, ...args }),
          v = await r.json();
        if (["40001", "40P01"].includes(v.code) && retries < 3) continue;
        return { status: r.status, v, retries };
      }
    }
    const good = (r) => (assert.equal(r.status, 200, r.v.message), r.v);
    const deny = (r, m) => (
      assert.ok(r.status >= 400),
      assert.equal(r.v.message, m)
    );
    const p = {
      given_name: "Dara",
      surname: "Vale",
      email: null,
      telephone: null,
    };
    async function register() {
      const key = randomUUID(),
        o = good(
          await call("review_registration", {
            profile: p,
            request_key: key,
            after_id: null,
          }),
        );
      const d = { profile: o.profile, review: o.review, request_key: key };
      return { receipt: good(await call("register_customer", d)), d };
    }
    const registered = await register(),
      customer = registered.receipt.customer_id,
      twin = (await register()).receipt.customer_id;
    const detail = (id = customer, who = token) =>
      call("customer_profile", { customer: id }, who);
    const find = (search, who = token) =>
      call("search_customer_profiles", { search, after_id: null }, who);
    const contact = {
        email: " DARA@EXAMPLE.INVALID ",
        telephone: "+27 (82) 222-2222",
      },
      normalized = { email: "dara@example.invalid", telephone: "+27822222222" };
    const cmd = (expected, contacts = contact, id = customer) => ({
      customer: id,
      expected,
      request_key: randomUUID(),
      contacts,
    });
    const offer = async (d, who = token) => ({
      ...d,
      review: good(await call("review_contacts", d, who)).review,
    });
    const submit = (d, who = token) => call("correct_contacts", d, who);
    const keyOf = ({ customer, expected, review, request_key }) => ({
      customer,
      expected,
      review,
      request_key,
    });
    const recover = (d, who = token) => call("contact_receipt", keyOf(d), who);
    assert.deepEqual(good(await detail()), { ...p, customer, revision: 1 });
    assert.equal(good(await find("Dara Vale")).length, 2);
    for (const bad of [
      { email: null },
      { telephone: null },
      { ...contact, email: "" },
      { ...contact, telephone: "()" },
      { ...contact, given_name: "X" },
      { ...contact, email: "broken" },
      { ...contact, telephone: "5" },
      { ...contact, email: "x".repeat(3000) },
    ]) {
      deny(await call("review_contacts", cmd(1, bad)), "invalid_contacts");
    }
    deny(
      await call("review_contacts", cmd(1, { email: null, telephone: null })),
      "unchanged_contacts",
    );
    const empty = randomUUID();
    txn(
      `insert into reserve_internal.customers values('${empty}','${target}')`,
    );
    for (const id of [empty, randomUUID()]) {
      deny(await detail(id), "profile_unavailable");
      assert.deepEqual(good(await find(id)), []);
    }
    const foreign = (await createBusiness(token, "UTC")).target;
    txn(`update reserve.tenants set status='ACTIVE' where id='${foreign}'`);
    deny(
      await call("customer_profile", { target: foreign, customer }),
      "profile_unavailable",
    );
    assert.equal(
      good(
        await call("search_customer_profiles", {
          target: foreign,
          search: "Dara Vale",
          after_id: null,
        }),
      ).length,
      0,
    );
    const user = await newUser(),
      peer = await authorize(f.client, user.token),
      member = randomUUID(),
      role = randomUUID();
    txn(`insert into reserve.users(id) values('${user.id}');insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${user.id}','ACTIVE');
 insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${role}','${target}','CUSTOM','contact_desk','Contact desk')`);
    const assign = (r) =>
      txn(
        `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${r}')`,
      );
    const caps = (rights) =>
      txn(
        `delete from reserve.role_permissions where role_id='${role}';insert into reserve.role_permissions values ${rights.map((c) => `('${role}','${c}')`).join(",")}`,
      );
    let twinRev = 1;
    for (const n of [1, 2, 3, 4]) {
      assign("10000000-0000-4000-8000-00000000000" + n);
      if (n === 4) {
        deny(await detail(twin, peer), "unauthorized");
        continue;
      }
      const c = await offer(
        cmd(
          twinRev,
          { ...normalized, email: "role" + n + "@example.invalid" },
          twin,
        ),
        peer,
      );
      assert.equal(good(await submit(c, peer)).revision, ++twinRev);
    }
    assign(role);
    for (const rights of [
      ["customers.read_all", "customers.update"],
      ["tenant.read", "customers.update"],
      ["tenant.read", "customers.read_assigned", "customers.update"],
    ]) {
      caps(rights);
      deny(await find("Dara Vale", peer), "unauthorized");
      deny(await detail(twin, peer), "unauthorized");
    }
    caps(["tenant.read", "customers.read_all"]);
    good(await detail(twin, peer));
    deny(
      await call("review_contacts", cmd(twinRev, contact, twin), peer),
      "unauthorized",
    );
    caps(["tenant.read", "customers.read_all", "customers.update"]);
    const independent = await offer(cmd(twinRev, contact, twin), peer);
    caps(["tenant.read", "customers.read_all"]);
    deny(await submit(independent, peer), "unauthorized");
    caps(["tenant.read", "customers.read_all", "customers.update"]);
    good(await submit(independent, peer));
    caps(["tenant.read"]);
    deny(await recover(independent, peer), "unauthorized");
    for (const roleName of ["anon", "service_role", "authenticated"]) {
      for (const t of ["customer_profiles", "customer_contact_changes"])
        assert.equal(
          sql(
            `select has_any_column_privilege('${roleName}','reserve_internal.${t}','select,insert,update') or has_table_privilege('${roleName}','reserve_internal.${t}','delete')`,
          ),
          "f",
        );
      for (const sig of [
        "contact_access(uuid,boolean)",
        "contact_values(jsonb)",
        "contact_stamp(uuid,uuid,integer,uuid,jsonb)",
      ])
        assert.equal(
          sql(
            `select has_function_privilege('${roleName}','reserve_internal.${sig}','execute')`,
          ),
          "f",
        );
      if (roleName !== "authenticated")
        assert.equal(
          sql(
            `select has_function_privilege('${roleName}','public.reserve_correct_contacts(uuid,uuid,integer,uuid,jsonb,text)','execute')`,
          ),
          "f",
        );
    }
    const request = await offer(cmd(1));
    assert.deepEqual(good(await recover(request)), {
      recorded: false,
      obsolete: false,
    });
    const eventCount = () =>
      Number(
        sql(
          `select count(*) from reserve_internal.customer_contact_changes where customer_id='${customer}'`,
        ),
      );
    const args = { customer, service, location, practitioner, start_ms: at(9) },
      booking = {
        ...args,
        request_key: randomUUID(),
        review: good(await call("creation_review", args)).review,
      };
    for (const [table, op] of [
      ["customer_profiles", "update"],
      ["customer_contact_changes", "insert"],
    ]) {
      txn(`create function reserve_internal.contact_abort() returns trigger language plpgsql as $$begin raise exception 'synthetic failure';end$$;
 create trigger contact_abort after ${op} on reserve_internal.${table} for each row when(new.customer_id='${customer}') execute function reserve_internal.contact_abort()`);
      try {
        deny(await submit(request), "correction_unconfirmed");
        assert.equal(eventCount(), 0);
        assert.deepEqual(good(await detail()), { ...p, customer, revision: 1 });
      } finally {
        txn(
          `drop trigger contact_abort on reserve_internal.${table};drop function reserve_internal.contact_abort()`,
        );
      }
    }
    const [one, two] = await Promise.all([submit(request), submit(request)]);
    const receipt = good(one);
    assert.deepEqual(good(two), receipt);
    assert.equal(eventCount(), 1);
    assert.equal(receipt.revision, 2);
    assert.equal(receipt.email_changed, true);
    assert.equal(receipt.telephone_changed, true);
    assert.equal(
      sql(
        `select actor_user_id='${owner.id}' and actor_membership_id=(select id from reserve.memberships where tenant_id='${target}' and user_id='${owner.id}') and changed_at between now()-interval '1 minute' and now() from reserve_internal.customer_contact_changes where customer_id='${customer}'`,
      ),
      "t",
    );
    assert.equal(good(await find(normalized.email)).length, 2);
    assert.equal(
      good(
        await call("creation_customers", {
          search: normalized.email,
          after_id: null,
        }),
      ).length,
      2,
    );
    assert.deepEqual(good(await detail()), {
      ...p,
      ...normalized,
      customer,
      revision: 2,
    });
    const visit = good(
      await call("commit_creation", { ...booking, receipt_only: false }),
    );
    const originalRecords = records(target);
    const pair = await Promise.all([
      offer(cmd(2, { ...normalized, email: "next@example.invalid" })),
      offer(cmd(2, { ...normalized, telephone: null })),
    ]);
    const race = await Promise.all(pair.map((d) => submit(d)));
    assert.equal(race.filter((r) => r.status === 200).length, 1);
    deny(
      race.find((r) => r.status !== 200),
      "stale_revision",
    );
    assert.deepEqual(
      good(await recover(pair[race.findIndex((r) => r.status !== 200)])),
      { recorded: false, obsolete: true },
    );
    const clear = good(
      await submit(await offer(cmd(3, { email: null, telephone: null }))),
    );
    assert.equal(clear.revision, 4);
    assert.deepEqual(good(await detail()), { ...p, customer, revision: 4 });
    assert.deepEqual(good(await recover(request)), receipt);
    assert.deepEqual(good(await submit(request)), receipt);
    deny(
      await submit({
        ...request,
        contacts: { ...normalized, email: "different@example.invalid" },
      }),
      "request_conflict",
    );
    deny(await recover({ ...request, customer: twin }), "request_conflict");
    assert.deepEqual(
      good(
        await call("registration_receipt", {
          request_key: registered.d.request_key,
          review: registered.d.review,
        }),
      ),
      registered.receipt,
    );
    assert.deepEqual(
      good(await call("commit_creation", { ...booking, receipt_only: true })),
      visit,
    );
    assert.deepEqual(records(target), originalRecords);
    const revoked = await authorize(f.client, owner.token),
      sid = uuid(
        JSON.parse(Buffer.from(revoked.split(".")[1], "base64url")).session_id,
      );
    assert.equal(
      sql(
        `delete from auth.sessions where id='${sid}' and user_id='${owner.id}' and oauth_client_id='${f.client.client_id}' returning id`,
      ),
      sid,
    );
    deny(await recover(request, revoked), "unauthorized");
    withdrawClient(f.client);
    try {
      deny(await submit(request), "unauthorized");
      deny(await recover(request), "unauthorized");
    } finally {
      approveClient(f.client);
    }
    console.log(
      "PASS scope matrix, profile absence, normalization, atomic profile/event rollback, same-key replay, competing revisions, attribution, historical registration and booking receipts, pre-correction offer, revoked access",
    );
    const samples = new Map();
    for (let i = 0; i < 32; i++) {
      const measure = async (name, run, msg) => {
        const begin = performance.now(),
          r = await run(),
          ms = performance.now() - begin;
        if (i >= 2) {
          if (!samples.has(name)) samples.set(name, []);
          samples.get(name).push({ ms, retries: r.retries });
        }
        if (msg) {
          deny(r, msg);
          return;
        }
        return good(r);
      };
      await measure("search", () => find(customer));
      const current = await measure("detail", () => detail());
      const d = cmd(current.revision, {
          email: "sample" + i + "@example.invalid",
          telephone: null,
        }),
        rv = await measure("review", () => call("review_contacts", d)),
        signed = { ...d, review: rv.review };
      const stale = await offer(
        cmd(current.revision, {
          email: "other@example.invalid",
          telephone: null,
        }),
      );
      await measure("commit", () => submit(signed));
      await measure("conflict", () => submit(stale), "stale_revision");
      await measure("receipt", () => recover(signed));
    }
    for (const [name, rows] of samples) {
      const times = rows.map((r) => r.ms).sort((a, b) => a - b);
      console.log(
        "Contact benchmark",
        JSON.stringify({
          name,
          n: 30,
          warmups: 2,
          median: (times[14] + times[15]) / 2,
          p95: times[28],
          max: times[29],
          timeouts: 0,
          retries: rows.reduce((s, r) => s + r.retries, 0),
        }),
      );
    }
  }),
);
