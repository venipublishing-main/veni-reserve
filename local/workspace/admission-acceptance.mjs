import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { copyFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import {
  authorize,
  createBusiness,
  newUser,
  ok,
  registerClient,
  request,
  rpc,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";

const stack = process.argv[2];
const candidate = "20261125035248_reserve_canonical_product_admission.sql";
const client = await registerClient(),
  sibling = await registerClient(),
  user = await newUser(),
  peer = await newUser();
const token = await authorize(client, user.token),
  peerToken = await authorize(client, peer.token);
assert.equal(sql("select count(*) from reserve_internal.oauth_clients"),"0");
const approve = (enabled) =>
  sql(
    enabled
      ? `insert into reserve_internal.oauth_clients values ('${uuid(client.client_id)}')`
      : `delete from reserve_internal.oauth_clients where client_id='${uuid(client.client_id)}'`,
  );
const call = async (t, name, args = {}) => ok(await rpc(t, name, args));
const result = async (t, name, args) => {
  const r = await rpc(t, name, args);
  assert.equal(r.status, 200, name);
  return r.json();
};
const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
approve(true);
try {
  const { target } = await createBusiness(token),
    other = await createBusiness(peerToken);
  const attrs = {
    target,
    expected_revision: 1,
    display_name: "Verified synthetic revision",
    timezone: "America/New_York",
    default_locale: "en-ZA",
    default_currency: "ZAR",
    staff_member_singular: null,
    staff_member_plural: null,
  };
  const save = "save_tenant_business_settings";
  const evidence = () =>
    sql(
      `select jsonb_build_object('settings',to_jsonb(s),'history',(select jsonb_agg(to_jsonb(h) order by revision) from reserve_internal.tenant_business_settings_changes h where h.tenant_id=s.tenant_id)) from reserve_internal.tenant_business_settings s where tenant_id='${target}'`,
    );
  // Populate the Account-dependent records before installing the candidate.
  await call(peerToken, "save_business_onboarding", {target:other.target, expected:0, details:{
    email:"peer@example.invalid",phone:"",hours:Array(7).fill(null),min_notice_minutes:0,max_advance_days:30}});
  await call(peerToken,"create_catalogue_item",{target:other.target,kind:"staff",request_key:randomUUID(),
    attributes:{name:"Receipt",public_display_name:null,biography:null,status:"ACTIVE",public_visible:false,
      online_bookable:true,no_preference_eligible:true,sort_order:0}});
  sql(`begin; insert into veni_account_entitlements.organizations values ('${other.target}');
    insert into veni_account_entitlements.reserve_businesses values ('${other.target}','${other.target}');
    insert into veni_account_entitlements.reserve_publish_grants values
      (gen_random_uuid(),'${other.target}','${other.target}','free_pilot',now()-interval '1 minute',now()+interval '1 hour',null);
    commit`);
  const actorBody = () =>
    sql(
      "select md5(prosrc) from pg_proc where oid='veni_account_session.is_direct()'::regprocedure",
    );
  await test("populated forward migration retains rows, function identities, ACLs and Account helper", () => {
    const combinedTables = () => [...relations(), ...sql("select format('%I.%I',schemaname,tablename) from pg_tables where schemaname in ('public','performance','performance_internal','veni_account_routing','veni_account_entitlements') order by 1").split(/\r?\n/)];
    const tables = combinedTables(),
      before = snapshot(tables),
      actor = actorBody();
    const memberships = () =>
      sql(
        "select roleid,member,grantor,admin_option,inherit_option,set_option from pg_auth_members order by roleid,member,grantor",
      );
    const previousMemberships = memberships();
    const metadata = () =>
      sql(
        "select oid,proowner,proacl,prosecdef,provolatile,proconfig from pg_proc where pronamespace in ('reserve_internal'::regnamespace,'public'::regnamespace) and proname ~ '(tenant_|bootstrap_setup|setup_tenants)' order by oid",
      );
    const grants = metadata();
    const settingsSource = sql(
      "select md5(replace(prosrc,chr(13),'')) from pg_proc where oid='reserve_internal.save_tenant_business_settings(uuid,integer,text,text,text,text,text,text)'::regprocedure",
    );
    assert.equal(
      settingsSource,
      "e3e7709c912e968474f139e550339e5e",
      "rehearse from the reviewed canonical M2 delegate",
    );
    console.log("Pre-upgrade settings delegate fingerprint", settingsSource);
    copyFileSync(
      join(stack, "pending", candidate),
      join(stack, "supabase/migrations", candidate),
    );
    execFileSync(
      process.execPath,
      [
        "node_modules/supabase/dist/supabase.js",
        "migration",
        "up",
        "--local",
        "--workdir",
        stack,
      ],
      { stdio: "inherit" },
    );
    assert.deepEqual(combinedTables(), tables);
    assert.equal(snapshot(tables), before);
    assert.equal(actorBody(), actor);
    assert.equal(metadata(), grants);
    assert.equal(memberships(), previousMemberships);
    console.log("Populated upgrade preserved", tables.length, "relations.");
  });
  assert.equal(
    sql(
      "select position('reserve_internal.authenticated_session_user()' in prosrc)>0 from pg_proc where oid='reserve_internal.settings_actor()'::regprocedure",
    ),
    "t",
    "admission migration required before denial tests",
  );
  await test("committed withdrawal after successful workspace read denies a later settings write without changing any record", async () => {
    assert.equal(
      (await call(token, "workspace_context", { target })).selected.id,
      target,
    );
    const before = evidence();
    approve(false);
    try {
      assert.deepEqual(await result(token, save, attrs), {
        error: "unauthorized",
      });
      const after = evidence();
      assert.equal(after, before);
      for (const [stage, payload] of [
        ["before", before],
        ["after", after],
      ]) {
        const { settings, history } = JSON.parse(payload);
        assert.equal(settings.revision, 1);
        assert.equal(history.length, 1);
        console.log(
          stage,
          "settings revision",
          settings.revision,
          "change rows",
          history.length,
        );
      }
    } finally {
      approve(true);
    }
    assert.equal((await call(token, save, attrs)).revision, 2);
    assert.equal((await result(token, save, attrs)).error, "revision_conflict");
  });
  const wrong = await authorize(sibling, user.token);
  await test("all seven families reject an unapproved sibling at public entry points", async () => {
    for (const [name, args] of [
      ["bootstrap_setup_tenant", { request_key: randomUUID() }],
      ["read_tenant_business_settings", { target }],
      [save, attrs],
      ["list_tenant_themes", { target }],
      [
        "create_tenant_theme",
        { target, theme_name: "Synthetic", design_tokens: {} },
      ],
      ["read_tenant_theme", { target, theme: randomUUID() }],
      [
        "read_tenant_theme_revision",
        { target, theme: randomUUID(), requested: 1 },
      ],
      [
        "save_tenant_theme_revision",
        { target, theme: randomUUID(), expected: 1, design_tokens: {} },
      ],
      ...["locations", "services", "staff", "eligibility"].map((k) => [
        "list_tenant_" + k,
        { target },
      ]),
      ...[
        ["location", "location"],
        ["service", "service"],
        ["staff", "staff"],
        ["eligibility", "link"],
      ].map(([name, key]) => [
        "save_tenant_" + name,
        { target, [key]: null, expected: 0, attributes: {} },
      ]),
    ]) {
      const denied = await result(wrong, name, args);
      assert.equal(
        denied.error,
        name === "bootstrap_setup_tenant" ? "unauthenticated" : "unauthorized",
        name,
      );
    }
    assert.deepEqual(await result(wrong, "list_setup_tenants", {}), []);
    assert.equal((await result(user.token, save, attrs)).error, "unauthorized");
    assert.equal(await result(user.token, "current_reserve_user", {}), null);
  });
  await test("authenticated SQL delegates enforce admission even without the public wrapper", async () => {
    // The genuine JWT has been checked by Auth and PostgREST. Exercise the same
    // effective SQL role directly without adding any exposed schema or test RPC.
    const claims = JSON.parse(Buffer.from(wrong.split(".")[1], "base64url"));
    assert.equal(claims.sub, user.id);
    assert.equal(claims.client_id, sibling.client_id);
    const signatures = sql(
      "select p.proname,p.pronargs from pg_proc p where pronamespace='reserve_internal'::regnamespace and proname ~ '^(list_tenant_|read_tenant_|save_tenant_|create_tenant_theme$|bootstrap_setup_tenant$)' order by proname",
    ).split(/\r?\n/);
    assert.equal(signatures.length, 16);
    const expressions = signatures.map((row) => {
      const [name, n] = row.split("|");
      assert.match(name, /^[a-z_]+$/);
      return (
        "select reserve_internal." +
        name +
        "(" +
        Array(Number(n)).fill("null").join(",") +
        ")->>'error'"
      );
    });
    // Keep verified numeric/string claims opaque to SQL parsing.
    const literal = JSON.stringify(claims).replaceAll("'", "''");
    const denied = sql(
      "begin isolation level serializable;set local role authenticated;set local request.jwt.claims='" +
        literal +
        "';" +
        expressions.join(";") +
        ";rollback",
    ).split(/\r?\n/);
    assert.equal(denied.length, 16);
    for (let i = 0; i < 16; i++)
      assert.equal(
        denied[i],
        signatures[i].startsWith("bootstrap_")
          ? "unauthenticated"
          : "unauthorized",
      );
    assert.equal(
      (
        await request("/rest/v1/tenant_business_settings", {
          headers: {
            Authorization: "Bearer " + wrong,
            "Accept-Profile": "reserve_internal",
          },
        })
      ).status,
      406,
    );
  });
  await test("valid Reserve configuration operations retain tenant, audit and replay semantics", async () => {
    const key = randomUUID(),
      boot = () => call(token, "bootstrap_setup_tenant", { request_key: key });
    const created = await boot();
    assert.equal((await boot()).tenant_id, created.tenant_id);
    assert.ok(
      (await call(token, "list_setup_tenants")).some((t) => t.id === target),
    );
    const theme = await call(token, "create_tenant_theme", {
      target,
      theme_name: "Synthetic",
      design_tokens: {
        primary: "#abcdef",
        accent: "#000001",
        typography: "serif",
      },
    });
    assert.equal(theme.current_revision, 1);
    const location = await call(token, "save_tenant_location", {
      target,
      location: null,
      expected: 0,
      attributes: {
        name: "Synthetic",
        kind: "PHYSICAL",
        description: null,
        timezone_override: null,
        public_visible: true,
        sort_order: 0,
        status: "ACTIVE",
      },
    });
    const service = await call(token, "save_tenant_service", {
      target,
      service: null,
      expected: 0,
      attributes: {
        name: "Synthetic",
        description: null,
        category: null,
        duration_minutes: 30,
        price_minor_units: 100,
        currency_override: "ZAR",
        price_display: "AMOUNT",
        buffer_before_minutes: 0,
        buffer_after_minutes: 0,
        min_notice_minutes: null,
        max_advance_days: null,
        public_visible: true,
        online_bookable: true,
        sort_order: 0,
        status: "ACTIVE",
      },
    });
    const staff = await call(token, "list_tenant_staff", { target });
    assert.equal(staff.staff.length, 1);
    const link = await call(token, "save_tenant_eligibility", {
      target,
      link: null,
      expected: 0,
      attributes: {
        kind: "STAFF_SERVICE",
        staff_id: staff.staff[0].staff_id,
        service_id: service.service_id,
        location_id: null,
        enabled: true,
        duration_override_minutes: null,
        buffer_before_override_minutes: null,
        buffer_after_override_minutes: null,
        price_override_minor_units: null,
        online_bookable_override: null,
      },
    });
    for (const value of [location, service, link])
      assert.equal(value.revision, 1);
  });
  await test("valid product admission preserves foreign, capability, membership and lifecycle denials", async () => {
    const denied = async (t) =>
      assert.equal(
        (await result(t, save, { ...attrs, expected_revision: 2 })).error,
        "tenant_unavailable",
      );
    await denied(peerToken);
    const member = randomUUID();
    txn(
      `insert into reserve.memberships(id,user_id,tenant_id,status) values('${member}','${peer.id}','${target}','ACTIVE');insert into reserve.membership_roles(membership_id,role_id) values('${member}','10000000-0000-4000-8000-000000000003')`,
    );
    await denied(peerToken);
    txn(
      `insert into reserve.membership_roles(membership_id,role_id) values('${member}','10000000-0000-4000-8000-000000000001')`,
    );
    await call(peerToken, "read_tenant_business_settings", { target });
    txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
    await denied(peerToken);
    for (const status of ["SUSPENDED", "ARCHIVED"]) {
      txn(`update reserve.tenants set status='${status}' where id='${target}'`);
      await denied(token);
    }
    assert.equal(
      (await call(peerToken, "workspace_context", { target: other.target }))
        .selected.id,
      other.target,
    );
  });
  await test("withdrawn consent, expired and revoked sessions lose admission", async () => {
    const fresh = await createBusiness(token);
    sql(
      `update auth.oauth_consents set revoked_at=now() where user_id='${user.id}' and client_id='${uuid(client.client_id)}'`,
    );
    assert.equal(
      (await result(token, save, { ...attrs, target: fresh.target })).error,
      "unauthorized",
    );
    sql(
      `update auth.sessions set not_after=now()-interval '1 second' where user_id='${peer.id}' and oauth_client_id='${uuid(client.client_id)}'`,
    );
    assert.equal(
      (await result(peerToken, save, { ...attrs, target: other.target })).error,
      "unauthorized",
    );
    const refreshedPeer = await authorize(client, peer.token);
    await call(refreshedPeer, "read_tenant_business_settings", {
      target: other.target,
    });
    sql(
      `delete from auth.sessions where user_id='${peer.id}' and oauth_client_id='${uuid(client.client_id)}'`,
    );
    assert.equal(
      (await result(refreshedPeer, save, { ...attrs, target: other.target }))
        .error,
      "unauthorized",
    );
  });
} finally {
  approve(false);
}
