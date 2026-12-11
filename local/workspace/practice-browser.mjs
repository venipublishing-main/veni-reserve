import {
  bindAccount,
  interactiveLogin,
  startAccount,
} from "./interactive-account.mjs";
// Run against the verified disposable stack in argv[2]. The only privileged
// operations are local OAuth registration and initial platform admission.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { writeFileSync, unlinkSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { setTimeout as delay } from "node:timers/promises";
import {
  registerClient,
  approveClient,
  newUser,
  authorize,
  rpc,
  ok,
  localProvider,
  workerOrigin,
  request,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";
import { startBudgetProxy } from "./budget-proxy.mjs";
import { practiceDay } from "./practice-day.mjs";

const app = workerOrigin,
  preview = process.argv.includes("--preview");
const smoke = process.argv.includes("--shift-smoke");
const shift = smoke || process.argv.includes("--shift");
const installation=process.argv.includes("--installation");
let practice,dispatchBindings;
const preparedPreview =
  !!process.env.RESERVE_ACCOUNT_CHECKOUT &&
  (installation || shift || preview || process.argv.includes("--preview-smoke"));
async function setup() {
  if (preparedPreview) {
    const { configurePractice } = await import("./practice-fixture.mjs");
    const f = await configurePractice(installation && process.argv.includes("--five") ? 5 : 2);
    practice = f;
    if (installation){
      dispatchBindings=(await import("./installation/fixture.mjs")).install(f);
    }else if (shift || ["http://127.0.0.1:57021","http://127.0.0.2:57021"].includes(localProvider.origin)) {
      const {enrollPractice}=await import("./pilot-enrollment.mjs");
      enrollPractice(f);
    }
    if(!installation){
    const start_ms = f.day.starts[0],
      args = { ...f.ids, start_ms };
    const offer = await f.call(f.first, "creation_review", args);
    const receipt = await f.call(f.first, "commit_creation", {
      ...args,
      review: offer.review,
      request_key: randomUUID(),
      receipt_only: false,
    });
    assert.ok(receipt.appointment_id);
    }
    return {
      client: f.client,
      manager: f.owner,
      reception: f.first,
      colleague: f.second,
      assigned: f.assigned,
      owner: f.owner.access,
      tenant: f.target,
    };
  }
  const client = await registerClient();
  approveClient(client);
  const manager = await newUser(),
    reception = await newUser(),
    colleague = await newUser(),
    assigned = await newUser();
  const owner = await authorize(client, manager.token);
  const { tenant_id } = await ok(
    await rpc(owner, "bootstrap_setup_tenant", { request_key: randomUUID() }),
  );
  const tenant = uuid(tenant_id);
  sql(
    "begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='" +
      tenant +
      "';commit",
  );
  return { client, manager, reception, colleague, assigned, owner, tenant };
}
const { client, manager, reception, colleague, assigned, owner, tenant } =
  await setup();
const dir = resolve(".tmp/practice-browser");
mkdirSync(dir, { recursive: true });
const vars = {
  ...dispatchBindings,
  SUPABASE_URL: localProvider.origin,
  SUPABASE_PUBLISHABLE_KEY: localProvider.publishableKey,
  VENI_ACCOUNT_MODE: "shared",
  VENI_OAUTH_CLIENT_ID: client.client_id,
  VENI_OAUTH_CLIENT_SECRET: client.client_secret,
  VENI_OAUTH_COOKIE_KEY: randomBytes(32).toString("base64url"),
};
const local = (path, init = {}) =>
  globalThis.fetch(new URL(path, app), { ...init, redirect: "manual" });
const cookie = (res, name) =>
  res.headers
    .getSetCookie()
    .find((s) => s.startsWith(name + "="))
    ?.split(";")[0];
const spans = [];
let browser, deskBrowser, peer,
  server,
  accountServer,
  proxy,
  created = false,
  stopping = false;
try {
  writeFileSync(
    ".dev.vars",
    Object.entries(vars)
      .map(([k, v]) => k + "=" + JSON.stringify(v))
      .join("\n"),
    { flag: "wx", mode: 0o600 },
  );
  created = true;
  proxy = installation ? undefined : shift ? await (await import("./qualification/bridge.mjs")).bridge() : await startBudgetProxy(localProvider.transportOrigin, true);
  function startWorker(port) {
  const worker = spawn(
    process.execPath,
    [
      resolve("node_modules/vite/bin/vite.js"),
      "--host",
      "127.0.0.1",
      "--port",
      port,
      "--strictPort",
      "--config",
      "local/workspace/budget.vite.config.ts",
    ],
    {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        RESERVE_REQUEST_PROVIDER: localProvider.origin,
        RESERVE_REQUEST_ORIGIN: app,
        RESERVE_TEST_PROXY_PORT: String(proxy?.port ?? 0),
        RESERVE_SHIFT_BRIDGE: shift ? "1" : "0",
        RESERVE_DIRECT_WORKER: installation ? "1" : "0",
      },
    },
  );
  worker.stderr.on("data", (chunk) => {
    const text = chunk.toString();
    const code = text.match(
      /ECONNRESET|EPIPE|EADDRINUSE|ERR_[A-Z_]+|FATAL ERROR|out of memory|Assertion failed/i,
    )?.[0];
    if (code) console.error("Local Worker diagnostic", code);
  });
  worker.once("exit", (code, signal) => {
    if (!stopping) console.log("Local Worker process exit", code, signal);
  });
  return worker;
  }
  server=startWorker(new URL(app).port);
  let ready = false;
  for (let i = 0; i < 360; i++) {
    assert.equal(server.exitCode, null, "Local Worker exited");
    try {
      if ((await local("/health")).ok) {
        ready = true;
        break;
      }
    } catch {
      /* starting */
    }
    await delay(500);
  }
  assert.ok(
    ready,
    "Local Worker did not become ready on its dedicated loopback port",
  );
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const launch = () => chromium.launch({
    channel: process.platform === "win32" ? "msedge" : "chromium",
    headless: !preview,
  });
  browser=await launch();
  async function restart(){
    await deskBrowser?.close();
    deskBrowser=await launch();
  }
  if(shift || installation)await restart();
  const website = process.env.RESERVE_ACCOUNT_CHECKOUT;
  if (website) accountServer = await startAccount(website);
  async function login(account, existingPage) {
    const ctx =
      existingPage?.context() ??
      (await ((shift || installation) && account === reception ? deskBrowser : browser).newContext({ viewport: { width: 1280, height: 900 } }));
    if (website) {
      if (!existingPage)
        await bindAccount(ctx, website, localProvider, client.client_id, app);
      const page = existingPage ?? (await ctx.newPage());
      await interactiveLogin(page, account, app, localProvider);
      return existingPage ?? observe(page);
    }
    const login = await local("/login"),
      start = await local(login.headers.get("location"));
    const authorize = await request(start.headers.get("location"));
    const id = new URL(authorize.headers.get("location")).searchParams.get(
      "authorization_id",
    );
    const path = "/auth/v1/oauth/authorizations/" + id,
      headers = {
        Authorization: "Bearer " + account.token,
        "Content-Type": "application/json",
      };
    const details = await ok(await request(path, { headers }));
    const accepted = details.redirect_url
      ? details
      : await ok(
          await request(path + "/consent", {
            method: "POST",
            headers,
            body: JSON.stringify({ action: "approve" }),
          }),
        );
    const callback = await local(accepted.redirect_url, {
      headers: { Cookie: cookie(start, "vr_transaction") },
    });
    assert.equal(callback.status, 303);
    const session = cookie(callback, "vr_session");
    assert.ok(session);
    await ctx.addCookies([
      {
        name: "vr_session",
        value: session.slice("vr_session=".length),
        url: app,
        httpOnly: true,
        sameSite: "Strict",
      },
    ]);
    if (existingPage) return existingPage;
    return observe(await ctx.newPage());
  }
  function observe(page) {
    page.setDefaultTimeout(25000);
    page.on("response", (r) => {
      const h = r.headers();
      const path = new URL(r.url()).pathname;
      const last = path.split("/").at(-1);
      const operation = /^[a-z-]{1,30}$/.test(last) ? last : "scoped-record";
      if (
        h["x-reserve-request"] &&
        r.url().startsWith(app + "/api/workspace/")
      ) {
        // Routes may carry private IDs. Keep fixed operation labels, timings and the random trace ID.
        spans.push({
          id: h["x-reserve-request"],
          status: r.status(),
          operation,
          timing: h["server-timing"],
          calls: Number(h["x-reserve-rpc-count"]),
          method: r.request().method(),
        });
      }
      if (r.status() >= 400 && path.startsWith("/api/workspace"))
        console.log(
          "Workspace HTTP",
          r.status(),
          /^[a-z-]{1,30}$/.test(path.split("/").at(-1))
            ? path.split("/").at(-1)
            : "scoped-record",
        );
    });
    return page;
  }
  const team = await Promise.all(
    [manager, reception, colleague, assigned].map((account) => login(account)),
  );
  if (website)
    console.log(
      "Interactive Account accepted four independent browser sessions",
    );
  if (preparedPreview) {
    for (const [i, surface] of [
      "settings",
      "calendar",
      "today",
      "today",
    ].entries()) {
      const path = "/app/tenants/" + tenant + "/" + surface;
      let response = await team[i].goto(app + path);
      if (shift && response?.status() === 503) {
        console.log("Shift surface returned 503 during setup",surface);
        response = await team[i].goto(app + path);
      }
      assert.equal(response?.status(), 200);
      assert.equal(new URL(team[i].url()).pathname, path);
      await team[i].locator("main").waitFor();
    }
    console.log(
      "Prepared manager, two receptionists and assigned practitioner workspaces",
    );
    if(installation && !preview){
      const {rehearse}=await import("./installation/desks.mjs");
      const port=String(Number(new URL(app).port)+2);
      const startPeer=async()=>{
        peer=startWorker(port);
        for(let i=0;i<180;i++){
          assert.equal(peer.exitCode,null);
          if(await globalThis.fetch("http://127.0.0.1:"+port+"/health",{redirect:"manual"}).then(r=>r.ok,()=>false))return;
          await delay(500);
        }
        throw Error("Second Worker unavailable");
      };
      await startPeer();
      await rehearse({team,practice,app,login,port,restart:async()=>{
        const stopped = new Promise(resolve=>peer.once("exit",resolve));
        assert.ok(peer.kill());
        await stopped;
        await startPeer();
        await restart();
      }});
    }
    if(shift){
      // The practitioner is off the reception floor after the initial access check.
      await team[3].context().close();
      const {receptionShift}=await import("./reception-shift.mjs");
      await receptionShift({team,practice,app,login,dir,restart,smoke});
    }
  } else if (process.argv.includes("--continuity")) {
    assert.ok(
      website,
      "Interactive Account authority is required for the continuity rehearsal",
    );
    const { qualifyContinuity } = await import("./desk-continuity.mjs");
    await qualifyContinuity({
      team,
      accounts: [manager, reception, colleague, assigned],
      owner,
      tenant,
      client,
      app,
      login,
    });
  } else
    await practiceDay({
      pages: team,
      ensureSession: async (page) => {
        const account = [manager, reception, colleague, assigned][
          team.indexOf(page)
        ];
        const status = await page.request.get(app + "/api/workspace/context", {
          headers: { "X-Reserve-Subject": account.id },
          maxRedirects: 0,
        });
        if (status.status() === 401) {
          console.log(
            "Private workspace returned 401 after session expiry. Completing a fresh Reserve PKCE sign-in.",
          );
          await login(account, page);
          return true;
        }
        assert.equal(status.status(), 200);
        return false;
      },
      accounts: [reception, colleague, assigned],
      app,
      tenant,
      dir,
      preview,
    });
  if (preview) {
    console.log("Local practice preview is open. Close the browser to finish.");
    await new Promise((r) => browser.once("disconnected", r));
  }
} catch (error) {
  const message = String(error.message)
    .replace(/\b[0-9a-f]{64}\b/g, "[redacted]")
    .replace(/\?[^\s")]+/g, "?[redacted]")
    .replace(/[\w.+-]+@[\w.-]+/g, "[redacted]");
  console.error("Working-day rehearsal stopped", message);
  process.exitCode = 1;
} finally {
  writeFileSync(
    resolve(dir, "workspace-timing.json"),
    JSON.stringify(spans, null, 2),
  );
  if(shift) for(const span of spans) console.log("Worker span",JSON.stringify(span));
  accountServer?.close();
  stopping = true;
  await deskBrowser?.close();
  await browser?.close();
  peer?.kill();
  server?.kill();
  if (created) unlinkSync(".dev.vars");
  await proxy?.close();
}
