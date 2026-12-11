import { request } from "node:http";
import { Buffer } from "node:buffer";
import { URL } from "node:url";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { sql, uuid } from "../../practitioner-schedules/fixture.mjs";

export async function rehearse({
  team,
  practice: p,
  app,
  login,
  port,
  restart,
}) {
  const [manager, desk] = team,
    users = [p.owner, p.first, p.second],
    target = uuid(p.target);
  const base = app + "/api/workspace/tenants/" + target + "/";
  // Send one browser's workspace POSTs to a separate workerd process without
  // changing the signed origin, cookie, body or CSRF headers. No upstream proxy.
  let peerPosts = 0;
  const viaPeer = async (page) =>
    page.route(base + "**", async (route) => {
      const req = route.request();
      const url = new URL(req.url());
      assert.equal(url.origin, app);
      assert.equal(url.hostname, "127.0.0.1");
      if (req.method() !== "POST") return route.fallback();
      peerPosts++;
      const headers = await req.allHeaders();
      await new Promise((resolve, reject) => {
        const out = request(
          {
            hostname: "127.0.0.1",
            port,
            path: url.pathname,
            method: "POST",
            headers: {
              ...headers,
              host: url.host,
              "accept-encoding": "identity",
            },
          },
          (res) => {
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("error", reject);
            res.on("end", () =>
              route
                .fulfill({
                  status: res.statusCode,
                  body: Buffer.concat(chunks),
                  headers: {
                    "content-type": "application/json",
                    "x-reserve-dispatch":
                      res.headers["x-reserve-dispatch"] ?? "",
                    "server-timing": res.headers["server-timing"] ?? "",
                  },
                })
                .then(resolve, reject),
            );
          },
        );
        out.on("error", reject);
        out.end(req.postDataBuffer());
      });
    });
  await viaPeer(team[2]);
  const samples = {},
    seen = new Set(),
    roster = new Set();
  let receipts = 0,
    original;
  function sample(op, ms) {
    (samples[op] ??= []).push(Math.round(ms));
  }
  async function post(i, path, body, phase) {
    const start = performance.now();
    const r = await team[i].evaluate(
      async ({ url, subject, body }) => {
        const res = await globalThis.fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Reserve-Subject": subject,
          },
          body: JSON.stringify(body),
        });
        return {
          status: res.status,
          decision: res.headers.get("X-Reserve-Dispatch"),
          timing: res.headers.get("server-timing"),
          data: await res.json(),
        };
      },
      { url: base + path, subject: users[i].id, body },
    );
    const op = path.split("/").at(-1);
    sample(op, performance.now() - start);
    if (r.status !== 200)
      console.log(
        "Desk failure",
        op,
        r.status,
        r.decision,
        r.data.error,
        r.timing,
      );
    assert.equal(r.status, 200, op);
    if (phase) assert.equal(r.decision, phase, op);
    return r.data;
  }
  async function write(i, path, input) {
    const start = performance.now();
    const result = await post(i, path, input, "committed");
    if (i === 1 && path === "creation/commit" && !original)
      original = { input, result };
    const receipt = await post(
      i,
      path.replace(/\/commit$/, "") + "/receipt",
      input,
      "recovery",
    );
    assert.deepEqual(receipt, result);
    receipts++;
    sample(path.split("/").at(-1) + "_verified", performance.now() - start);
    return result;
  }
  const { target: business, ...ids } = p.ids;
  assert.equal(business, target);
  // At n=10 nearest-rank p95 equals the maximum. Keep the maximum and
  // collect at least twenty distinct samples per lifecycle class.
  const rounds = 20;
  for (let wave = 0; wave < rounds; wave++) {
    const selected = await Promise.all(
      [1, 2].map(async (i) => {
        const practitioner = p.staff[(2 * wave + i - 1) % p.staff.length];
        roster.add(practitioner);
        const on_date = new Date(p.day.starts[0] + (4 + wave) * 86400000)
          .toISOString()
          .slice(0, 10);
        const query = { ...ids, practitioner };
        const day = await post(i, "creation/day", { ...query, on_date });
        assert.ok(day.starts.length > 0);
        const choice = { ...query, start_ms: day.starts[0] };
        const { review } = await post(i, "creation/review", choice);
        return { ...choice, review, request_key: randomUUID() };
      }),
    );
    // Finish both reviews before releasing the pair. Never stagger the writes.
    await Promise.all(
      [1, 2].map(async (i) => {
        const record = await write(i, "creation/commit", selected[i - 1]);
        const id = uuid(record.appointment_id);
        assert.ok(!seen.has(id));
        seen.add(id);
        let expected = 1;
        for (const action of i === 1
          ? ["confirmation", "check-in", "start-service", "complete-service"]
          : ["cancel"]) {
          const changed = await write(i, "appointments/" + id + "/" + action, {
            request_key: randomUUID(),
            expected,
            ...(i === 2 ? { reason: "OTHER" } : {}),
          });
          assert.equal(changed.revision, ++expected);
        }
      }),
    );
  }
  assert.equal(roster.size, p.staff.length);
  assert.equal(seen.size, 2 * rounds);
  assert.equal(receipts, 7 * rounds);
  const audit = JSON.parse(
    sql(`select jsonb_build_object('appointments',count(*),'revisions',sum(a.revision),
 'gaps',count(*) filter(where not exists(select from reserve_internal.operator_booking_requests r where (r.tenant_id,r.appointment_id)=(a.tenant_id,a.id))
 or exists(select from generate_series(1,a.revision) n where
 not exists(select from reserve_internal.appointment_history h where (h.tenant_id,h.appointment_id,h.revision)=(a.tenant_id,a.id,n))
 or not exists(select from reserve_internal.appointment_outbox o where (o.tenant_id,o.appointment_id,o.revision)=(a.tenant_id,a.id,n)))),
 'overlaps',count(*) filter(where reserve_internal.consumes_capacity(a.status) and exists(select from reserve_internal.appointments b where
 (b.tenant_id,b.staff_id)=(a.tenant_id,a.staff_id) and b.id<>a.id and b.occupied && a.occupied and reserve_internal.consumes_capacity(b.status))))
 from reserve_internal.appointments a where a.tenant_id='${target}'`),
  );
  assert.deepEqual(audit, {
    appointments: 2 * rounds,
    revisions: 7 * rounds,
    gaps: 0,
    overlaps: 0,
  });
  const button = (page, name) =>
    page.getByRole("button", { name, exact: true });
  const input = (page, name) =>
    page.locator(
      "xpath=.//label[normalize-space(text()[1])=" +
        JSON.stringify(name) +
        "]//input",
    );
  const visit = (page, view) =>
    page.goto(app + "/app/tenants/" + target + "/" + view);
  await visit(desk, "clients");
  await input(desk, "Full name, email, phone or customer ID").fill(
    "family@example.invalid",
  );
  await button(desk, "Find customer").click();
  await desk.getByRole("button", { name: /Alex Lake/ }).click();
  for (let n = 0; n < 6; n++) {
    await button(desk, "Edit contact details").click();
    await input(desk, "Email").fill(
      n % 2 ? "alex@example.invalid" : "alex-office@example.invalid",
    );
    await button(desk, "Review changes").click();
    const t = performance.now();
    await button(desk, "Confirm contact correction").click();
    await desk
      .getByText("Correction recorded at revision " + (n + 2) + ".", {
        exact: true,
      })
      .waitFor();
    sample("contact_visible", performance.now() - t);
  }
  await visit(manager, "settings");
  await button(manager, "Load booking limits").click();
  for (let n = 0; n < 6; n++) {
    await input(manager, "No-show grace (minutes)").fill(String(6 + n));
    const started = performance.now();
    const pending = manager.waitForResponse(
      (r) => r.url().endsWith("/save-grace") && r.request().method() === "POST",
    );
    await button(manager, "Save grace period").click();
    assert.equal((await pending).status(), 200);
    await manager.getByText("No-show grace saved.", { exact: true }).waitFor();
    sample("manager_save", performance.now() - started);
    const state = await p.manage("read_no_show_grace", {});
    assert.equal(state.no_show_grace_minutes, 6 + n);
  }
  assert.equal(peerPosts, 6 * rounds);
  await restart();
  team[1] = await login(p.first);
  await viaPeer(team[1]);
  const beforeReconnect = peerPosts;
  const after = await post(1, "creation/receipt", original.input, "recovery");
  assert.deepEqual(after, original.result);
  assert.equal(peerPosts, beforeReconnect + 1);
  console.log(
    "PASS independent Worker processes, Worker restart, fresh browser process, new PKCE session and original creation receipt after lifecycle changes",
  );
  const summary = {};
  for (const [op, times] of Object.entries(samples)) {
    times.sort((a, b) => a - b);
    summary[op] = {
      n: times.length,
      p95: times[Math.ceil(times.length * 0.95) - 1],
      max: times.at(-1),
    };
  }
  console.log(
    "Installation results",
    JSON.stringify({
      roster: roster.size,
      rounds,
      receipts,
      audit,
      peerPosts,
      summary,
    }),
  );
  for (const [op, { p95 }] of Object.entries(summary)) {
    const objective = ["day", "commit", "commit_verified"].includes(op)
      ? 2000
      : ["review", "receipt"].includes(op)
        ? 500
        : 1000;
    assert.ok(p95 <= objective, op + " p95 above objective");
  }
}
