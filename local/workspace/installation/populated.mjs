// Reuse the existing synthetic practice, Commercial and inventory fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import process from "node:process";
import console from "node:console";
import {
  approveClient,
  authorize,
  signIn,
  registerClient,
  localProvider,
  rpc,
  ok,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import {
  relations,
  summary,
  functions,
  security,
} from "../upgrade-inventory.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";
import { install } from "./fixture.mjs";

const [stack, commercial] = process.argv.slice(2);
assert.equal(localProvider.origin, "http://127.0.0.1:59421");
const count = () =>
  sql("select count(*) from supabase_migrations.schema_migrations");
assert.equal(count(), "59");
const profile = [
  {
    name: "Synthetic Meridian Optics",
    services: ["Sight assessment", "Lens fitting"],
  },
  {
    name: "Synthetic Fern Music School",
    services: ["Piano lesson", "Theory tutorial"],
  },
];
const client = await registerClient();
approveClient(client);
const firms = [];
for (const options of profile) {
  const p = await configurePractice(2, {
    ...options,
    client,
    async onNewAccount(u) {
      assert.equal(
        sql(
          "select count(*) from reserve.memberships where user_id='" +
            uuid(u.id) +
            "'",
        ),
        "0",
      );
    },
    async onDraft(user, target) {
      const details = {
        email: "owner@example.invalid",
        phone: "",
        hours: [["09:00", "17:00"], null, null, null, null, null, null],
        min_notice_minutes: 0,
        max_advance_days: 30,
      };
      assert.equal(
        (
          await ok(
            await rpc(user.access, "save_business_onboarding", {
              target,
              expected: 0,
              details,
            }),
          )
        ).revision,
        1,
      );
      const fresh = await authorize(client, await signIn(user));
      assert.equal(
        (await ok(await rpc(fresh, "read_business_onboarding", { target })))
          .revision,
        1,
      );
      assert.equal(
        sql(
          "select status from reserve.tenants where id='" + uuid(target) + "'",
        ),
        "SETUP",
      );
    },
  });
  firms.push(p);
}
assert.notEqual(firms[0].target, firms[1].target);
function selection(p, index) {
  return { ...p.ids, start_ms: p.day.starts[index] };
}
async function reviewed(p, index) {
  const selected = selection(p, index);
  const { review } = await p.call(p.first, "creation_review", selected);
  return {
    ...selected,
    review,
    receipt_only: false,
    request_key: randomUUID(),
  };
}
const records = [];
for (const p of firms) {
  const input = await reviewed(p, 0);
  const original = await p.call(p.first, "commit_creation", input);
  const confirm = {
    target: p.target,
    booking: original.appointment_id,
    expected: 1,
    request_key: randomUUID(),
    receipt_only: false,
  };
  const changed = await p.call(p.first, "confirm_pending_appointment", confirm);
  assert.equal(changed.revision, 2);
  enrollPractice(p);
  records.push({ input, original, confirm, changed });
}
console.log(
  "PASS fresh Account signups, separate owners, resumed onboarding drafts, service configuration, invitations and historical creation/lifecycle receipts",
);
execFileSync(
  process.execPath,
  [
    "local/workspace/commercial-populated.mjs",
    stack,
    commercial,
    "--preflight",
  ],
  {
    input: JSON.stringify(
      firms.map((f) => ({
        id: f.owner.id,
        target: f.target,
        access: f.owner.access,
      })),
    ),
    stdio: ["pipe", "inherit", "inherit"],
  },
);
const schemaFilter =
  "n.nspname not in ('pg_catalog','information_schema') and n.nspname not like 'pg_%'";
const writers = JSON.parse(
  readFileSync("docs/engineering/m6-28/writers.json", "utf8"),
);
const hashes = () =>
  JSON.parse(
    sql(
      `set search_path='';select jsonb_object_agg(proname,encode(sha256(convert_to(replace(pg_get_functiondef(p.oid),chr(13)||chr(10),chr(10)),'UTF8')),'hex')) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='reserve_internal' and proname in ('change_appointment','write_reviewed_booking')`,
    ),
  );
const catalog = () =>
  JSON.parse(
    sql(`set search_path=''; select jsonb_object_agg(kind||':'||identity,encode(sha256(convert_to(definition,'UTF8')),'hex')) from (
select 'relation',c.oid::regclass::text,to_jsonb(row(c.relowner,c.relacl,c.relrowsecurity,c.relforcerowsecurity))::text
 from pg_class c join pg_namespace n on n.oid=c.relnamespace where ${schemaFilter} and c.relkind in ('r','p','v','m','S','f') and not(n.nspname='reserve_internal' and c.relname in ('desk_gateway','desk_installations','desk_permits','desk_retirements'))
union all select 'routine',p.oid::regprocedure::text,to_jsonb(row(proowner,prosecdef,proconfig,
 case when n.nspname='reserve_internal' and proname='permitted_named_desk' then null else proacl end,
 case when n.nspname='reserve_internal' and proname in ('change_appointment','write_reviewed_booking') then null else pg_get_functiondef(p.oid) end))::text
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace where ${schemaFilter} and prokind in ('f','p') and not(n.nspname='reserve_internal' and proname in ('consume_desk_permit','desk_subject','desk_installation_change') or n.nspname='public' and proname='reserve_desk_dispatch')
union all select 'membership',concat(roleid,'/',member,'/',grantor),to_jsonb(m)::text from pg_auth_members m
union all select 'default',oid::text,to_jsonb(a)::text from pg_default_acl a
) entry(kind,identity,definition)`),
  );
const fingerprints = () =>
  sql(`select encode(sha256(convert_to(string_agg(v,chr(10) order by v),'UTF8')),'hex') from unnest(array[
 ${["public", "auth", "performance", "arcana"].map((n) => `(select string_agg(concat_ws('|',schemaname,tablename,policyname,roles,cmd,qual,with_check),chr(10) order by tablename,policyname) from pg_policies where schemaname='${n}')`).join(",")}]) v`);
const pre = summary(),
  acl = JSON.parse(functions()),
  policies = security(),
  sibling = fingerprints();
const initial = catalog();
for (const [name, pair] of Object.entries(writers))
  assert.equal(hashes()[name], pair[0]);
const file = "20261211102752_reserve_staff_dispatch.sql";
copyFileSync(
  join(stack, "pending", file),
  join(stack, "supabase/migrations", file),
);
execFileSync(
  process.execPath,
  [
    "node_modules/supabase/dist/supabase.js",
    "migration",
    "up",
    "--local",
    "--workdir",
    resolve(stack),
  ],
  { stdio: "inherit" },
);
assert.equal(count(), "60");
assert.ok(summary() === pre, "existing Reserve rows changed");
assert.equal(fingerprints(), sibling);
const updated = catalog();
// PostgreSQL 17 gives a non-superuser role creator ADMIN only. The migration
// revokes its separate SET/INHERIT grant before commit. Match the automatic
// membership by principals and options, while comparing every other grant.
const creatorGrant =
  sql(`select 'membership:'||concat(roleid,'/',member,'/',grantor)
  from pg_auth_members where roleid='reserve_dispatcher'::regrole and member='postgres'::regrole
  and grantor='supabase_admin'::regrole and admin_option and not inherit_option and not set_option`);
assert.ok(creatorGrant && Object.hasOwn(updated, creatorGrant));
assert.ok(!Object.hasOwn(initial, creatorGrant));
delete updated[creatorGrant];
const drift = [
  ...new Set([...Object.keys(initial), ...Object.keys(updated)]),
].filter((key) => initial[key] !== updated[key]);
assert.deepEqual(drift, [], "unexpected catalog drift");
for (const [name, pair] of Object.entries(writers))
  assert.equal(hashes()[name], pair[1]);
const current = JSON.parse(functions()),
  afterPolicies = security();
for (const [name, v] of Object.entries(acl)) {
  if (name.includes(".permitted_named_desk(")) {
    assert.ok(current[name][3].reserve_dispatcher);
    delete current[name][3].reserve_dispatcher;
  }
  assert.deepEqual(current[name], v, name);
}
for (const [name, value] of Object.entries(policies))
  assert.deepEqual(afterPolicies[name], value, name);
assert.deepEqual(
  Object.keys(current)
    .filter((key) => !Object.hasOwn(acl, key))
    .map((key) => key.split("(")[0])
    .sort(),
  [
    "reserve_desk_dispatch",
    "reserve_internal.consume_desk_permit",
    "reserve_internal.desk_installation_change",
    "reserve_internal.desk_subject",
  ].sort(),
);
console.log(
  "PASS 59→60 preserved",
  relations.length,
  "populated Reserve relations,",
  Object.keys(acl).length,
  "routine ACLs and owners, previous RLS, sibling objects, default privileges, memberships and exact writer definitions",
);
let shared;
for (const [i, p] of firms.entries()) {
  const other = firms[1 - i];
  const { input, original, confirm, changed } = records[i];
  const token = await authorize(client, await signIn(p.first));
  p.first.access = token;
  assert.deepEqual(
    await p.call(p.first, "commit_creation", { ...input, receipt_only: true }),
    original,
  );
  assert.deepEqual(
    await p.call(p.first, "confirm_pending_appointment", {
      ...confirm,
      receipt_only: true,
    }),
    changed,
  );
  const next = await reviewed(p, 5);
  assert.equal((await rpc(token, "commit_creation", next)).status, 403);
  const bindings = install(p, { enrolled: true, paused: true });
  if (shared) assert.equal(bindings.RESERVE_DESK_CREDENTIAL, shared);
  shared = bindings.RESERVE_DESK_CREDENTIAL;
  const target = p.target;
  async function admit(user, command, key, credential = shared) {
    const { request } = await import(
      "../../practitioner-schedules/fixture.mjs"
    );
    return request("/rest/v1/rpc/reserve_desk_dispatch", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + user.access,
        "X-Reserve-Installation": credential,
      },
      body: JSON.stringify({
        target,
        command_name: command,
        operation_key: key,
        deadline_ms: Date.now() + 5000,
        recovery: false,
      }),
    });
  }
  assert.equal(
    (await admit(p.first, "commit_creation", next.request_key)).status,
    403,
  );
  sql(
    "update reserve_internal.desk_installations set accepting=true where tenant='" +
      uuid(target) +
      "'",
  );
  for (const user of [other.first, other.owner])
    assert.equal(
      (await admit(user, "commit_creation", next.request_key)).status,
      403,
    );
  for (const secret of ["", "wrong"])
    assert.equal(
      (await admit(p.first, "commit_creation", next.request_key, secret))
        .status,
      403,
    );
  const { request } = await import("../../practitioner-schedules/fixture.mjs");
  async function commit(name, body) {
    const { permit } = await ok(await admit(p.first, name, body.request_key));
    return ok(
      await request("/rest/v1/rpc/reserve_" + name, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + token,
          "X-Reserve-Permit": permit,
        },
        body: JSON.stringify(body),
      }),
    );
  }
  const booking = await commit("commit_creation", next);
  const action = {
    target,
    booking: uuid(booking.appointment_id),
    expected: 1,
    request_key: randomUUID(),
    reason: "OTHER",
    receipt_only: false,
  };
  const result = await commit("cancel_scheduled_appointment", action);
  if (i === 0) {
    await p.manage("save_tenant_location", {
      location: null,
      expected: 0,
      attributes: {
        name: "Second synthetic site",
        kind: "PHYSICAL",
        status: "ACTIVE",
        description: null,
        timezone_override: null,
        public_visible: false,
        sort_order: 1,
      },
    });
    assert.equal(
      (await admit(p.first, "commit_creation", randomUUID())).status,
      403,
    );
    console.log(
      "PASS a second active location closes new desk admission for that business",
    );
  }
  sql(
    "update reserve_internal.desk_installations set accepting=false where tenant='" +
      uuid(target) +
      "'",
  );
  assert.deepEqual(
    await p.call(p.first, "cancel_scheduled_appointment", {
      ...action,
      receipt_only: true,
    }),
    result,
  );
  assert.deepEqual(
    await p.call(p.first, "commit_creation", { ...next, receipt_only: true }),
    booking,
  );
  assert.throws(() =>
    sql(
      "delete from reserve_internal.desk_installations where tenant='" +
        uuid(target) +
        "'",
    ),
  );
  assert.equal(
    sql(
      "select count(*) from reserve_internal.named_desk_envelopes where tenant_id='" +
        uuid(target) +
        "'",
    ),
    "1",
  );
}
console.log(
  "PASS two businesses, one gateway credential, isolated appointments, reauthentication, original receipts and retained paused installations",
);
console.log(
  "SELF-SERVICE INCOMPLETE: private organization/binding, pilot review, ACTIVE transition and seat provisioning required technical intervention",
);
