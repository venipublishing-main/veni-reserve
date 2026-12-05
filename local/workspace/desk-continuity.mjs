import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import console from "node:console";
import { setTimeout as delay } from "node:timers/promises";
import {
  rpc,
  ok,
  request,
  authorize,
} from "../practitioner-schedules/fixture.mjs";

// One real idle interval, concurrent desks, explicit sign-in and live central withdrawal.
export async function qualifyContinuity({
  team,
  accounts,
  owner,
  tenant,
  client,
  app,
  login,
}) {
  const [mgr, desk, idle] = team;
  const other = (
    await ok(
      await rpc(owner, "bootstrap_setup_tenant", { request_key: randomUUID() }),
    )
  ).tenant_id;
  for (const account of accounts.slice(1, 3)) {
    const code = randomBytes(32).toString("hex");
    const base = {
      target: tenant,
      member: null,
      email: null,
      role_code: null,
      request_key: null,
      code,
    };
    await ok(
      await rpc(owner, "practice_team", {
        ...base,
        action: "invite",
        email: account.credentials.email,
        role_code: "reception",
        request_key: randomUUID(),
      }),
    );
    const token = await authorize(client, account.token);
    await ok(await rpc(token, "practice_team", { ...base, action: "accept" }));
  }
  async function state(page, account, t) {
    return page.evaluate(
      async ({ route, id }) => {
        const r = await globalThis.fetch(route, {
          cache: "no-store",
          headers: { "X-Reserve-Subject": id },
        });
        const value = await r.json();
        return { status: r.status, selected: value.selected?.id ?? null };
      },
      { route: "/api/workspace/tenants/" + t + "/context", id: account.id },
    );
  }
  for (const [p, a] of [
    [mgr, accounts[0]],
    [desk, accounts[1]],
    [idle, accounts[2]],
  ]) {
    assert.equal((await state(p, a, tenant)).selected, tenant);
  }
  assert.equal((await state(mgr, accounts[0], other)).selected, other);
  assert.ok(
    [403, 404].includes((await state(desk, accounts[1], other)).status),
  );
  await desk.reload();
  assert.equal((await state(desk, accounts[1], tenant)).selected, tenant);
  await desk.context().setOffline(true);
  await assert.rejects(() => state(desk, accounts[1], tenant));
  await desk.context().setOffline(false);
  assert.equal((await state(desk, accounts[1], tenant)).selected, tenant);
  // The browser loses an actual committed invitation response. Keep the original
  // key in the synthetic operator's recovery record and repeat only that request.
  const lostInput = {
    action: "invite",
    member: null,
    email: accounts[3].credentials.email,
    role_code: "staff",
    code: randomBytes(32).toString("hex"),
    request_key: randomUUID(),
  };
  const endpoint = app + "/api/workspace/tenants/" + tenant + "/practice/team";
  let persisted;
  const issue = (page) =>
    page.evaluate(
      async ({ url, subject, body }) => {
        const r = await globalThis.fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Reserve-Subject": subject,
          },
          body: JSON.stringify(body),
        });
        return { status: r.status, receipt: await r.json() };
      },
      { url: endpoint, subject: accounts[0].id, body: lostInput },
    );
  await mgr.route(
    endpoint,
    async (route) => {
      const upstream = await route.fetch();
      assert.equal(upstream.status(), 200);
      persisted = await upstream.json();
      await route.abort("failed");
    },
    { times: 1 },
  );
  await assert.rejects(() => issue(mgr));
  assert.ok(persisted?.id);
  const cookies = await idle.context().cookies(app);
  const expiry = cookies.find((c) => c.name === "vr_session")?.expires;
  assert.ok(expiry > 0 && expiry * 1000 - Date.now() <= 301000);
  let samples = 0;
  while (Date.now() < expiry * 1000 + 1500) {
    await delay(
      Math.min(25000, Math.max(1, expiry * 1000 + 1500 - Date.now())),
    );
    const live = await state(desk, accounts[1], tenant);
    if (live.status === 401) await login(accounts[1], desk);
    else assert.equal(live.selected, tenant);
    samples++;
  }
  assert.equal((await state(idle, accounts[2], tenant)).status, 401);
  await login(accounts[2], idle);
  assert.equal((await state(idle, accounts[2], tenant)).selected, tenant);
  await mgr.context().close();
  const fresh = await login(accounts[0]);
  assert.equal((await state(fresh, accounts[0], other)).selected, other);
  const reconciled = await issue(fresh);
  assert.equal(reconciled.status, 200);
  assert.deepEqual(reconciled.receipt, persisted);
  const forgotten = await request(
    "/auth/v1/user/oauth/grants?client_id=" + client.client_id,
    {
      method: "DELETE",
      headers: { Authorization: "Bearer " + accounts[2].token },
    },
  );
  assert.equal(forgotten.status, 204);
  assert.ok(
    [401, 403].includes((await state(idle, accounts[2], tenant)).status),
  );
  assert.equal((await state(fresh, accounts[0], tenant)).selected, tenant);
  console.log(
    "Interactive continuity passed",
    JSON.stringify({
      activeDeskSamples: samples,
      independentOperators: 3,
      renewal: "explicit",
      networkRecovery: true,
      originalKeyReconciled: true,
      idleExpired: true,
      centralConsentWithdrawn: true,
      freshContext: true,
    }),
  );
}
