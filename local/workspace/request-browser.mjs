import assert from "node:assert/strict";
import console from "node:console";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { URL } from "node:url";
import { mkdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import process from "node:process";
import { performance } from "node:perf_hooks";
import {
  newUser,
  sql,
  request as auth,
  ok,
} from "../practitioner-schedules/fixture.mjs";
import { keyFile } from "../published-catalogue/fixture.mjs";
import { startBudgetProxy, delayCommit } from "./budget-proxy.mjs";

export async function requestBrowser({
  f,
  t,
  submit,
  reader,
  q,
  date,
  guest,
  resetAttempts,
}) {
  const root = resolve(process.env.RESERVE_TEST_WORKER_ROOT ?? "."),
    out = resolve(".tmp/request-evidence");
  mkdirSync(out, { recursive: true });
  const app = "http://127.0.0.1:59431",
    provider = "http://127.0.0.1:59421";
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const proxy = await startBudgetProxy(provider, true),
    user = await newUser(),
    member = randomUUID();
  sql(`begin isolation level serializable;insert into reserve.users(id) values('${user.id}') on conflict do nothing;
 insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${t}','${user.id}','ACTIVE');
 insert into reserve.membership_roles select '${member}',id from reserve.roles where kind='SYSTEM' and code='reception';commit`);
  const vars = {
    SUPABASE_URL: provider,
    SUPABASE_PUBLISHABLE_KEY: readFileSync(keyFile, "utf8").trim(),
    VENI_ACCOUNT_MODE: "shared",
    VENI_OAUTH_CLIENT_ID: f.client.client_id,
    VENI_OAUTH_CLIENT_SECRET: f.client.client_secret,
    VENI_OAUTH_COOKIE_KEY: randomBytes(32).toString("base64url"),
  };
  let server,
    browser,
    owns = false;
  try {
    writeFileSync(
      join(root, ".dev.vars"),
      Object.entries(vars)
        .map(([k, v]) => k + "=" + JSON.stringify(v))
        .join("\n"),
      { flag: "wx", mode: 0o600 },
    );
    owns = true;
    server = spawn(
      process.execPath,
      [
        resolve("node_modules/vite/bin/vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        "59431",
        "--strictPort",
        "--config",
        "local/workspace/budget.vite.config.ts",
      ],
      {
        cwd: root,
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          RESERVE_TEST_PROXY_PORT: String(proxy.port),
          RESERVE_REQUEST_PROVIDER: provider,
          RESERVE_REQUEST_ORIGIN: app,
        },
      },
    );
    const local = (path, init = {}) =>
      globalThis.fetch(new URL(path, app), { ...init, redirect: "manual" });
    for (let i = 0; i < 100; i++) {
      assert.equal(server.exitCode, null, "Worker exited");
      try {
        if ((await local("/health")).ok) break;
      } catch {
        /* Worker is starting. */
      }
      await delay(500);
    }
    const login = await local("/login"),
      start = await local(login.headers.get("location"));
    const cookie = (r, name) =>
      r.headers
        .getSetCookie()
        .find((v) => v.startsWith(name + "="))
        ?.split(";")[0];
    assert.equal(login.status, 302);
    assert.ok([302, 303].includes(start.status));
    const trans = cookie(start, "vr_transaction"),
      authorize = await auth(start.headers.get("location"));
    const consentId = new URL(
      authorize.headers.get("location"),
    ).searchParams.get("authorization_id");
    const path = "/auth/v1/oauth/authorizations/" + consentId;
    const headers = {
      Authorization: "Bearer " + user.token,
      "Content-Type": "application/json",
    };
    await ok(await auth(path, { headers }));
    const accepted = await ok(
      await auth(path + "/consent", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "approve" }),
      }),
    );
    const finish = await local(accepted.redirect_url, {
      headers: { Cookie: trans },
    });
    assert.equal(finish.status, 303);
    const session = cookie(finish, "vr_session");
    assert.ok(session);
    browser = await chromium.launch({
      headless: true,
      channel: process.platform === "win32" ? "msedge" : "chromium",
    });
    const ctx = await browser.newContext();
    await ctx.addCookies([
      {
        name: "vr_session",
        value: session.slice("vr_session=".length),
        url: app,
        httpOnly: true,
        sameSite: "Strict",
      },
    ]);
    const page = await ctx.newPage(),
      errors = [];
    page.on("pageerror", () => errors.push("page error"));
    for (const [device, width, height] of [
      ["desktop", 1280, 900],
      ["tablet", 820, 1024],
      ["mobile", 390, 844],
    ]) {
      resetAttempts();
      const slots = await reader.read({ q, date }),
        ticket = await submit(slots.starts.at(-1));
      await page.setViewportSize({ width, height });
      await page.goto(app + "/app/tenants/" + t + "/requests");
      const panel = page.getByRole("region", {
        name: "Reception request queue",
      });
      const row = panel.locator("li").filter({ hasText: ticket.key });
      const snap = async (name) => {
        await page.screenshot({
          path: join(out, device + "-" + name + ".png"),
          fullPage: true,
        });
        assert.ok(
          await page.evaluate(
            () =>
              globalThis.document.documentElement.scrollWidth <=
              globalThis.innerWidth,
          ),
        );
      };
      await row.waitFor();
      await snap("queue");
      await row.getByRole("button", { name: "Open request" }).click();
      const decline = device === "tablet";
      await panel
        .getByRole("button", {
          name: decline ? "Review decline" : "Review acceptance",
        })
        .click();
      const confirm = panel.getByRole("button", {
        name: decline ? "Confirm decline" : "Confirm acceptance",
      });
      await confirm.waitFor();
      await snap("decision");
      const sample = delayCommit(device === "mobile" ? "before" : "after");
      const response = page.waitForResponse((r) =>
        r.url().endsWith("/requests/commit"),
      );
      await confirm.click();
      assert.equal((await response).status(), 503);
      assert.ok(performance.now() - sample.started >= 4800);
      assert.equal(!!sample.committed, device !== "mobile");
      const envelopes = await page.evaluate(() =>
        Object.keys(globalThis.localStorage)
          .filter((k) => k.startsWith("reserve.request-decision."))
          .map((k) => JSON.parse(globalThis.localStorage.getItem(k))),
      );
      assert.equal(envelopes.length, 1);
      assert.deepEqual(Object.keys(envelopes[0]).sort(), [
        "decision",
        "expected",
        "operation",
        "reason",
        "request_id",
        "review",
      ]);
      assert.equal(envelopes[0].request_id, ticket.key);
      await page.reload();
      await panel
        .getByRole("button", { name: "Check recorded decision" })
        .click();
      if (device === "mobile") {
        await panel.getByText(/No decision has been recorded/).waitFor();
        await panel
          .getByRole("button", { name: "Retry original decision" })
          .click();
      }
      await panel.getByText(/Decision recorded ·/).waitFor();
      assert.equal(
        (await guest.recover(q.slug, ticket.key, ticket.secret)).state,
        decline ? "DECLINED" : "ACCEPTED",
      );
      if (!decline)
        await panel
          .getByRole("link", { name: "Open resulting appointment" })
          .waitFor();
      await snap("receipt");
      if (device === "desktop") {
        const link = panel.getByRole("link", {
            name: "Open resulting appointment",
          }),
          href = await link.getAttribute("href");
        await link.click();
        await page
          .getByRole("region", { name: "Appointment detail" })
          .getByText(/Booking reference/)
          .waitFor();
        await page.goto(
          app + "/app/tenants/" + t + "/calendar?view=day&day=" + date,
        );
        await page
          .getByRole("region", { name: "Operational calendar" })
          .locator("a")
          .filter({ hasText: "Wheel introduction" })
          .first()
          .waitFor();
        assert.ok(
          await page
            .locator("a")
            .evaluateAll(
              (links, path) =>
                links.some(
                  (a) => a.getAttribute("href")?.split("?")[0] === path,
                ),
              href,
            ),
        );
        const agenda = page.waitForResponse((r) =>
          r.url().includes("/agenda?"),
        );
        await page.goto(app + "/app/tenants/" + t + "/today");
        assert.equal((await agenda).status(), 200);
      }
    }
    assert.deepEqual(errors, []);
    console.log(
      "PASS desktop, tablet and mobile real Worker OAuth journeys, reviewed decisions and original-key recovery before and after the five-second timeout",
    );
  } finally {
    await browser?.close();
    server?.kill();
    proxy.close();
    if (owns) unlinkSync(join(root, ".dev.vars"));
  }
}
