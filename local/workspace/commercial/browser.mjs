import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { randomBytes, randomUUID } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import process from "node:process";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import {
  bindAccount,
  interactiveLogin,
  startAccount,
} from "../interactive-account.mjs";
import {
  authorize,
  localProvider,
  ok,
  request,
  signIn,
  workerOrigin,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";

export async function startJourneyBrowser(client, gateway, human = false) {
  const website = process.env.RESERVE_ACCOUNT_CHECKOUT,
    app = workerOrigin,
    site = new URL(app);
  site.port = String(Number(site.port) + 1);
  const source = execFileSync("git", [
    "-C",
    process.env.RESERVE_COMMERCIAL_CHECKOUT ?? ".tmp/commercial",
    "show",
    "fc1372ab091e5f28064e72e61517de1d024d0145:platforms/index.html",
  ]);
  const tmp = mkdtempSync(resolve(".tmp/discovery-"));
  mkdirSync(join(tmp, "platforms"));
  writeFileSync(join(tmp, "platforms/index.html"), source);
  execFileSync("git", ["init", "--quiet", tmp]);
  execFileSync("git", [
    "-C",
    tmp,
    "apply",
    resolve("integration/veni-publishing/website/reserve-discovery.patch"),
  ]);
  const discovery = readFileSync(
    join(tmp, "platforms/index.html"),
    "utf8",
  ).replace(
    "https://vf-reserve-app-preview.veni-reserve.workers.dev/",
    app + "/",
  );
  const settings = {
    SUPABASE_URL: localProvider.origin,
    SUPABASE_PUBLISHABLE_KEY: localProvider.publishableKey,
    VENI_ACCOUNT_MODE: "shared",
    VENI_OAUTH_CLIENT_ID: client.client_id,
    VENI_OAUTH_CLIENT_SECRET: client.client_secret,
    VENI_OAUTH_COOKIE_KEY: randomBytes(32).toString("base64url"),
    RESERVE_DESK_CREDENTIAL: gateway,
  };
  writeFileSync(
    ".dev.vars",
    Object.entries(settings)
      .map(([k, v]) => k + "=" + JSON.stringify(v))
      .join("\n"),
    { flag: "wx", mode: 0o600 },
  );
  let server, account, browser;
  async function close() {
    await browser?.close();
    server?.kill();
    account?.closeAllConnections();
    if (account) await new Promise((r) => account.close(r));
    unlinkSync(".dev.vars");
  }
  try {
    server = spawn(
      process.execPath,
      [
        resolve("node_modules/vite/bin/vite.js"),
        "--host",
        "127.0.0.1",
        "--port",
        new URL(app).port,
        "--strictPort",
        "--config",
        "local/workspace/budget.vite.config.ts",
      ],
      {
        stdio: "ignore",
        windowsHide: true,
        env: {
          ...process.env,
          RESERVE_REQUEST_PROVIDER: localProvider.origin,
          RESERVE_REQUEST_ORIGIN: app,
          RESERVE_DIRECT_WORKER: "1",
        },
      },
    );
    let ready = false;
    for (let i = 0; i < 300; i++) {
      assert.equal(server.exitCode, null);
      if (
        await globalThis.fetch(app + "/health").then(
          (r) => r.ok,
          () => false,
        )
      ) {
        ready = true;
        break;
      }
      await delay(500);
    }
    assert.ok(ready, "Disposable Worker startup");
    account = await startAccount(website);
    const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
      "playwright-core",
    );
    browser = await chromium.launch({
      headless: !human,
      channel: process.platform === "win32" ? "msedge" : "chromium",
    });
    async function discoveryPage() {
      const ctx = await browser.newContext();
      await bindAccount(ctx, website, localProvider, client.client_id, app);
      await ctx.route(site.origin + "/platforms/", (r) =>
        r.fulfill({ contentType: "text/html", body: discovery }),
      );
      const page = await ctx.newPage();
      await page.goto(site.origin + "/platforms/");
      return page;
    }
    async function signup() {
      const page = await discoveryPage();
      await page
        .getByRole("link", { name: /Explore Veni Reserve preview/ })
        .click();
      await page
        .getByRole("link", { name: "Try Playground" })
        .first()
        .waitFor();
      const home = page.url();
      await page.getByRole("link", { name: "Try Playground" }).first().click();
      await page.waitForURL("**/playground**");
      await page.goto(home);
      await page
        .getByRole("link", { name: "Create my business", exact: true })
        .first()
        .click();
      await page
        .getByRole("link", { name: "Create an account", exact: true })
        .click();
      const form = page.locator("[data-register-form]");
      const credentials = {
        email: randomUUID() + "@example.invalid",
        password: randomUUID() + "aB!",
      };
      await form.getByLabel("Email address").fill(credentials.email);
      await form
        .getByLabel("Password", { exact: true })
        .fill(credentials.password);
      await form.getByRole("checkbox").check();
      const result = page.waitForResponse(
        (r) =>
          new URL(r.url()).pathname === "/auth/v1/signup" &&
          r.request().method() === "POST",
      );
      await form.getByRole("button", { name: "Create Veni Account" }).click();
      const resp = await result;
      assert.ok(resp.ok(), "Account registration");
      // The Account page navigates after signup. Verify the new identity with
      // a fresh authenticated read after that document releases its response.
      const token = await signIn({ credentials });
      const current = await ok(
        await request("/auth/v1/user", {
          headers: { Authorization: "Bearer " + token },
        }),
      );
      const owner = {
        id: uuid(current.id),
        token,
        credentials,
        access: await authorize(client, token),
      };
      await interactiveLogin(page, owner, app, localProvider);
      async function createOwnerDraft() {
        await page
          .getByRole("button", { name: "Business setup", exact: true })
          .click();
        await page
          .getByRole("button", { name: "Create or recover business" })
          .click();
        await page.waitForURL("**/app/tenants/*/overview");
        return { tenant_id: uuid(new URL(page.url()).pathname.split("/")[3]) };
      }
      return { owner, createOwnerDraft, page };
    }
    async function operator(account, tenant) {
      const ctx = await browser.newContext();
      await bindAccount(ctx, website, localProvider, client.client_id, app);
      const page = await ctx.newPage();
      await interactiveLogin(page, account, app, localProvider);
      const invoke = async (path, body, loseResponse = false) => {
        const url = app + "/api/workspace/tenants/" + tenant + "/" + path;
        if (loseResponse)
          await page.route(
            url,
            async (route) => {
              const response = await route.fetch();
              assert.ok(
                response.ok(),
                "Worker committed before transport interruption",
              );
              await route.abort("failed");
            },
            { times: 1 },
          );
        const result = await page
          .evaluate(
            async ({ url, body, subject }) => {
              const r = await globalThis.fetch(url, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  "X-Reserve-Subject": subject,
                },
                body: JSON.stringify(body),
              });
              return { status: r.status, data: await r.json() };
            },
            { url, body, subject: account.id },
          )
          .catch((error) => {
            if (loseResponse) return { status: 0, data: null };
            throw error;
          });
        if (loseResponse) {
          assert.equal(result.status, 0);
          return null;
        }
        assert.equal(
          result.status,
          200,
          path + " " + result.status + " " + (result.data?.error ?? ""),
        );
        return result.data;
      };
      return Object.assign(invoke, { page });
    }
    async function checkDeadline(page, instant, zone, browserZone) {
      const session = await page.context().newCDPSession(page);
      try {
        await session.send("Emulation.setTimezoneOverride", {
          timezoneId: browserZone,
        });
        await page.reload();
        const section = page.getByRole("region", {
          name: "Private workspace activation",
        });
        const deadline = section.locator("time");
        await deadline.waitFor();
        assert.equal(
          await page.evaluate(
            () => Intl.DateTimeFormat().resolvedOptions().timeZone,
          ),
          browserZone,
        );
        assert.equal(await deadline.getAttribute("datetime"), instant);
        const shown = await deadline.innerText();
        const offset = zone === "UTC" ? 0 : 7200000;
        const local = new Date(Date.parse(instant) + offset);
        const date = local.toLocaleDateString("en-GB", {
          timeZone: "UTC",
          day: "2-digit",
          month: "long",
          year: "numeric",
        });
        assert.ok(shown.includes(date), shown);
        assert.ok(shown.includes(local.toISOString().slice(11, 19)), shown);
        assert.ok(shown.endsWith("(" + zone + ")"), shown);
        assert.match(await section.innerText(), /withdraw before/i);
        await section.screenshot({
          path:
            ".tmp/m629-reception-deadline-" +
            (zone === "UTC" ? "UTC" : "Johannesburg") +
            "-" +
            browserZone.replace("/", "-") +
            ".png",
        });
        return shown;
      } finally {
        await session.detach();
      }
    }
    return { signup, operator, discoveryPage, checkDeadline, close };
  } catch (error) {
    await close();
    throw error;
  }
}
