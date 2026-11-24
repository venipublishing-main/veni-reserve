import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { snapshot, relations } from "../published-catalogue/form-upgrade.mjs";
import {
  authorize,
  createBusiness,
  newUser,
  registerClient,
  rpc,
  sql,
  uuid,
  ok,
  request,
} from "../practitioner-schedules/fixture.mjs";

const dir = "integration/veni-publishing/supabase/migrations",
  file = readdirSync(dir).find((f) =>
    f.endsWith("_reserve_workspace_context.sql"),
  );
await test("populated M5 upgrade preserves every existing row", () => {
  const tables = relations(),
    before = snapshot(tables);
  assert.ok(tables.includes("reserve_internal.appointments"));
  copyFileSync(
    join(dir, file),
    join(process.argv[2], "supabase/migrations", file),
  );
  execFileSync(
    process.execPath,
    [
      "node_modules/supabase/dist/supabase.js",
      "migration",
      "up",
      "--local",
      "--workdir",
      process.argv[2],
    ],
    { stdio: "inherit" },
  );
  assert.deepEqual(relations(), tables);
  assert.equal(snapshot(tables), before);
});
const client = await registerClient(),
  otherClient = await registerClient(),
  user = await newUser(),
  peer = await newUser();
const token = await authorize(client, user.token),
  peerToken = await authorize(client, peer.token);
const ctx = async (t = token, target = null) =>
  ok(await rpc(t, "workspace_context", { target }));
const fault = async (t, target = null) =>
  (await (await rpc(t, "workspace_context", { target })).json()).error;
const approve = (condition) =>
  sql(
    "create or replace function reserve_internal.schedule_client_approved(client uuid) returns boolean language sql stable security invoker set search_path='' as $$select " +
      condition +
      "$$",
  );
try {
  await test("unprovisioned, anonymous and sibling clients denied", async () => {
    approve("false");
    assert.equal(await fault(token), "access_denied");
    assert.equal(
      (
        await request("/rest/v1/rpc/reserve_workspace_context", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        })
      ).ok,
      false,
    );
    approve("client='" + uuid(client.client_id) + "'::uuid");
    assert.equal(
      await fault(await authorize(otherClient, user.token)),
      "access_denied",
    );
    assert.equal(await fault(user.token), "access_denied");
  });
  await test("authenticated empty workspace is distinct from rejected identity", async () =>
    assert.deepEqual(await ctx(), { choices: [], selected: null }));
  const a = await createBusiness(token),
    b = await createBusiness(peerToken);
  await test("single owner, SETUP context and minimal projection", async () => {
    const c = await ctx();
    assert.equal(c.selected.id, a.target);
    assert.equal(c.selected.status, "SETUP");
    assert.ok(c.selected.capabilities.includes("tenant.settings_manage"));
    assert.deepEqual(Object.keys(c.choices[0]).sort(), [
      "id",
      "name",
      "status",
    ]);
    assert.deepEqual(Object.keys(c.selected).sort(), [
      "capabilities",
      "currency",
      "id",
      "locale",
      "name",
      "staffPlural",
      "status",
      "timezone",
    ]);
  });
  await test("unknown and foreign tenants have identical denial", async () => {
    for (const target of [randomUUID(), b.target])
      assert.equal(await fault(token, target), "tenant_unavailable");
  });
  const member = randomUUID(),
    role = (n) => "10000000-0000-4000-8000-00000000000" + n;
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${b.target}','${user.id}','ACTIVE');
 insert into reserve.membership_roles(membership_id,role_id) values('${member}','${role(3)}');update reserve.tenants set status='ACTIVE' where id='${b.target}'`);
  const replaceRole = (id) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles(membership_id,role_id) values('${member}','${id}')`,
    );
  await test("multi-tenant Reception resolves operational identity without private settings", async () => {
    assert.equal((await ctx()).selected, null);
    const c = (await ctx(token, b.target)).selected;
    assert.equal(c.status, "ACTIVE");
    assert.equal(c.name, "Synthetic business");
    assert.ok(c.capabilities.includes("appointments.read_all"));
    assert.ok(!c.capabilities.includes("tenant.settings_manage"));
  });
  await test("live Staff, Admin and custom capability changes", async () => {
    replaceRole(role(4));
    let c = (await ctx(token, b.target)).selected;
    assert.ok(c.capabilities.includes("appointments.read_own"));
    assert.ok(!c.capabilities.includes("appointments.read_all"));
    replaceRole(role(2));
    assert.ok(
      (await ctx(token, b.target)).selected.capabilities.includes(
        "tenant.settings_manage",
      ),
    );
    const custom = randomUUID();
    txn(
      `insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${b.target}','CUSTOM','synthetic','Synthetic');insert into reserve.role_permissions values('${custom}','tenant.read'),('${custom}','staff.read'),('${custom}','staff.manage')`,
    );
    replaceRole(custom);
    assert.deepEqual((await ctx(token, b.target)).selected.capabilities, [
      "staff.manage",
      "staff.read",
      "tenant.read",
    ]);
    txn(`delete from reserve.membership_roles where membership_id='${member}'`);
    assert.equal(await fault(token, b.target), "tenant_unavailable");
    replaceRole(role(3));
  });
  await test("suspended and archived expose lifecycle alone", async () => {
    for (const status of ["SUSPENDED", "ARCHIVED"]) {
      txn(
        `update reserve.tenants set status='${status}' where id='${b.target}'`,
      );
      const c = (await ctx(token, b.target)).selected;
      assert.equal(c.status, status);
      assert.equal(c.name, null);
      assert.deepEqual(c.capabilities, []);
    }
  });
  await test("withdrawn membership, consent and ended session lose context", async () => {
    txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
    assert.equal(await fault(token, b.target), "tenant_unavailable");
    sql(
      `update auth.oauth_consents set revoked_at=now() where user_id='${user.id}' and client_id='${uuid(client.client_id)}'`,
    );
    assert.equal(await fault(token), "access_denied");
    sql(
      `delete from auth.sessions where user_id='${peer.id}' and oauth_client_id='${uuid(client.client_id)}'`,
    );
    assert.equal(await fault(peerToken), "access_denied");
  });
} finally {
  approve("false");
}
