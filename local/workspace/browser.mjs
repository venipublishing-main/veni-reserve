import {rescheduleBrowser} from "./reschedule-browser.mjs";
import {cancellationBrowser,noShowBrowser} from "./cancellation-browser.mjs";
import { completionBrowser } from "./completion-browser.mjs";
import { lifecycleBrowser } from "./check-in-browser.mjs";
import {confirmationBrowser} from "./confirmation-browser.mjs";
import {detailBrowser} from "./detail-browser.mjs";
import {calendarBrowser} from "./calendar-browser.mjs";
import {agendaBrowser} from "./agenda-browser.mjs";
import assert from "node:assert/strict";
import process from "node:process";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

export async function workspaceBrowser({
  a,
  b,
  first,
  second,
  sql,
  app,
  call,
  authenticate,
}) {
  const { chromium } = createRequire(resolve(".tmp/edge/package.json"))(
    "playwright-core",
  );
  const channel = process.platform === "win32" ? "msedge" : "chromium";
  const browser = await chromium.launch({ channel, headless: true });
  const out = resolve(".tmp/workspace-edge");
  mkdirSync(out, { recursive: true });
  const ctx = await browser.newContext({
      viewport: { width: 1280, height: 860 },
    }),
    page = await ctx.newPage(),
    errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.setDefaultTimeout(12000);
  const path = (id, p = "overview") => app + "/app/tenants/" + id + "/" + p;
  const visit = async (url) => {
    const r = await page.goto(url);
    return r.status();
  };
  const heading = (name) =>
    page.getByRole("heading", { name, exact: true }).first().waitFor();
  const select = () =>
    page.getByRole("combobox", { name: "Business", exact: true });
  const member = randomUUID(),
    txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const role = (n) => "10000000-0000-4000-8000-00000000000" + n;
  const setRole = (n) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles(membership_id,role_id) values('${member}','${role(n)}')`,
    );
  // Competing commands come from a separate signed-in operator session.
  // Start a fresh one between suites on long runs. Never retry a denied command.
  async function signInCompetingOperator(actor) {
    const device = await browser.newContext();
    try {
      await authenticate(await device.newPage(), actor);
      const session = (await device.cookies(app)).find(c => c.name === "vr_session");
      assert.ok(session);
      actor.cookies = actor.cookies.split("; ").map(c =>
        c.startsWith("vr_session=") ? "vr_session=" + session.value : c
      ).join("; ");
    } finally {
      await device.close();
    }
  }
  const refreshAuthority = async () => {
    const verified = page.waitForResponse(
      (r) => r.url().endsWith("/context") && r.request().method() === "GET",
    );
    await page.evaluate(() =>
      globalThis.document.dispatchEvent(
        new globalThis.Event("visibilitychange"),
      ),
    );
    assert.equal((await verified).status(), 200);
  };
  async function refreshChoice(status) {
    txn(
      `update reserve.memberships set status='${status}' where id='${member}'`,
    );
    await refreshAuthority();
    await select().waitFor({
      state: status === "ACTIVE" ? "visible" : "detached",
    });
  }
  try {
    await authenticate(page, a);
    await heading("Business overview");
    assert.equal(await select().count(), 0);
    const headers = (await page.request.get(path(first))).headers();
    assert.match(headers["cache-control"], /no-store/);
    assert.match(headers["x-robots-tag"], /noindex/);
    txn(
      `insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${second}','${a.id}','ACTIVE');insert into reserve.membership_roles(membership_id,role_id) values('${member}','${role(3)}')`,
    );
    await refreshAuthority();
    await select().waitFor();
    await visit(app + "/app");
    await heading("Choose a business");
    await select().selectOption(first);
    await page.waitForURL(path(first));
    await agendaBrowser({page,sql,a,b,first,second,path,out,call,setRole});
    await calendarBrowser({page,sql,first,second,path,out,setRole,member,a,b,call});
    await detailBrowser({page,sql,first,second,path,out,setRole,member,a,b,call});
    await signInCompetingOperator(a);
    await confirmationBrowser({page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await lifecycleBrowser({page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await lifecycleBrowser({startService:true,page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await completionBrowser({page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await Promise.all([a,b].map(signInCompetingOperator));
    await cancellationBrowser({page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await noShowBrowser({page,sql,first,second,path,out,setRole,member,a,b,call,authenticate});
    await rescheduleBrowser({page,sql,first,second,path,out,a,b,authenticate});
    await Promise.all([a,b].map(signInCompetingOperator));
    for (const [name, viewport] of [
      ["desktop", { width: 1280, height: 860 }],
      ["tablet", { width: 768, height: 1024 }],
      ["mobile", { width: 390, height: 844 }],
    ]) {
      await page.setViewportSize(viewport);
      if (name === "tablet")
        await page.getByRole("button", { name: "Workspace menu" }).click();
      if (name === "mobile") {
        const more = page.getByRole("button", { name: "More", exact: true });
        if ((await more.getAttribute("aria-expanded")) === "true")
          await more.click();
        await more.click();
      }
      await page.locator("#ws-navigation").waitFor({ state: "visible" });
      await page.keyboard.press("Tab");
      assert.ok(
        await page.evaluate(() =>
          globalThis.document.activeElement.matches(":focus-visible"),
        ),
      );
      assert.ok(
        await page.evaluate(
          () =>
            globalThis.document.documentElement.scrollWidth <=
            globalThis.innerWidth,
        ),
      );
      await page.screenshot({ path: join(out, name + ".png") });
      console.log(
        "PASS",
        name,
        viewport.width + "x" + viewport.height,
        "grouped navigation, keyboard focus and viewport fit",
      );
    }
    await page.setViewportSize({ width: 1280, height: 860 });
    await visit(path(first, "settings"));
    const field = page.getByLabel("display name");
    await field.fill("Unsaved practice");
    await refreshChoice("REVOKED");
    assert.equal(await field.inputValue(), "Unsaved practice");
    await refreshChoice("ACTIVE");
    assert.equal(await field.inputValue(), "Unsaved practice");
    const settingsPath = "tenants/" + second + "/settings";
    const originalSettings = await (await call(b, settingsPath)).json();
    const rename = async (name, revision) => {
      const result = await call(b, settingsPath, "PUT", {
        expected_revision: revision,
        settings: { ...originalSettings.settings, display_name: name },
      });
      assert.equal(result.status, 200);
      return (await result.json()).revision;
    };
    const renamedRevision = await rename(
      "Renamed practice",
      originalSettings.revision,
    );
    await refreshAuthority();
    await select()
      .getByRole("option", { name: "Renamed practice" })
      .waitFor({ state: "attached" });
    assert.equal(await field.inputValue(), "Unsaved practice");
    await rename("Second practice", renamedRevision);
    await refreshAuthority();
    await select().selectOption(second);
    await page.getByRole("alertdialog").waitFor();
    await page.getByRole("button", { name: "Continue editing" }).click();
    assert.equal(await field.inputValue(), "Unsaved practice");
    await select().selectOption(second);
    await page
      .getByRole("button", { name: "Discard changes and leave" })
      .click();
    await page.waitForURL(path(second));
    assert.equal(
      await page.getByRole("link", { name: "Settings", exact: true }).count(),
      0,
    );
    assert.equal(await visit(path(second, "settings")), 403);
    assert.equal(
      (await call(a, "tenants/" + second + "/settings")).status,
      404,
    );
    const otherTab = await ctx.newPage();
    await authenticate(otherTab, b);
    const staleAgenda = await page.request.get(app+"/api/workspace/tenants/"+first+"/agenda",{headers:{"X-Reserve-Subject":a.id}});
    assert.equal(staleAgenda.status(),403);
    assert.equal((await staleAgenda.json()).items,undefined);
    for (const endpoint of ["new-request", "logout"]) {
      const stale = await page.request.post(
        app + "/api/workspace/" + endpoint,
        {
          headers: { Origin: app, "X-Reserve-Subject": a.id },
          maxRedirects: 0,
        },
      );
      assert.equal(stale.status(), 403);
      assert.ok(!stale.headers()["set-cookie"]);
    }
    assert.equal(
      (
        await otherTab.request.get(app + "/api/workspace/context", {
          headers: { "X-Reserve-Subject": b.id },
        })
      ).status(),
      200,
    );
    await otherTab.close();
    await authenticate(page, a);

    await visit(path(first));
    await page.route(
      path(second),
      async (route) => {
        setRole(4);
        await route.continue();
      },
      { times: 1 },
    );
    await select().selectOption(second);
    await page.waitForURL(path(second));
    await heading("Business overview");
    assert.ok(
      (await page.locator("body").innerText()).includes("Second practice"),
    );
    assert.equal(await visit(path(second, "appointments")), 404);
    await visit(path(first, "settings"));
    await field.waitFor();
    let release, started;
    const gate = new Promise((r) => (release = r)),
      arrived = new Promise((r) => (started = r));
    await page.route(
      "**/api/workspace/tenants/" + first + "/settings",
      async (route) => {
        const response = await route.fetch();
        started();
        await gate;
        await route.fulfill({ response }).catch(() => {});
      },
      { times: 1 },
    );
    await page.reload({ waitUntil: "domcontentloaded" });
    await arrived;
    await select().selectOption(second);
    await page.waitForURL(path(second));
    await select().selectOption(first);
    await page.waitForURL(path(first));
    release();
    assert.equal(await page.getByLabel("display name").count(), 0);
    await page.goBack();
    await heading("Business overview");
    assert.equal(await select().inputValue(), second);
    await visit(path(first, "settings"));
    await field.fill("Confirmed practice");
    let unlock, submitted;
    const hold = new Promise((r) => (unlock = r)),
      committed = new Promise((r) => (submitted = r));
    await page.route(
      "**/api/workspace/tenants/" + first + "/settings",
      async (route) => {
        const response = await route.fetch();
        submitted();
        await hold;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Save business settings" }).click();
    await committed;
    await refreshChoice("REVOKED");
    await refreshChoice("ACTIVE");
    await page.getByText("Saving in this business…").waitFor();
    await select().selectOption(second);
    assert.equal(page.url(), path(first, "settings"));
    unlock();
    await page.getByText("Saved revision 2.").waitFor();
    assert.equal(
      (await (await call(a, "tenants/" + first + "/settings")).json()).settings
        .display_name,
      "Confirmed practice",
    );
    assert.equal(
      (await (await call(b, "tenants/" + second + "/settings")).json()).settings
        .display_name,
      "Second practice",
    );
    await field.fill("Recovered practice");
    await page.route(
      "**/api/workspace/tenants/" + first + "/settings",
      async (route) => {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        await route.abort("failed");
      },
      { times: 1 },
    );
    await page.getByRole("button", { name: "Save business settings" }).click();
    await heading("Save outcome unconfirmed");
    await refreshChoice("REVOKED");
    await refreshChoice("ACTIVE");
    await heading("Save outcome unconfirmed");
    await select().selectOption(second);
    assert.equal(page.url(), path(first, "settings"));
    await page
      .getByRole("button", { name: "Read saved records", exact: true })
      .click();
    await page.getByText("Recovered practice · revision 3").waitFor();
    await page
      .getByRole("button", { name: /I verified the original outcome/ })
      .click();
    await field.waitFor();
    assert.equal(await field.inputValue(), "Recovered practice");
    txn(`update reserve.memberships set status='REVOKED' where id='${member}'`);
    await select().selectOption(second);
    await heading("Workspace destination unavailable");
    let resumeRead, requestStarted;
    const delayed = new Promise((r) => (resumeRead = r)),
      loading = new Promise((r) => (requestStarted = r));
    await page.route(
      "**/api/workspace/tenants/" + first + "/settings",
      async (route) => {
        const response = await route.fetch();
        requestStarted();
        await delayed;
        await route.fulfill({ response }).catch(() => {});
      },
      { times: 1 },
    );
    await page.goto(path(first, "settings"), { waitUntil: "domcontentloaded" });
    await loading;
    await page.locator("summary").click();
    await page
      .getByRole("button", { name: "Sign out of this browser" })
      .click();
    await page.waitForURL(app + "/");
    resumeRead();
    assert.equal(
      (await page.request.get(app + "/api/workspace/context")).status(),
      401,
    );
    await authenticate(page, b);
    await heading("Business overview");
    assert.equal(await select().count(), 0);
    assert.equal(await visit(path(first, "settings")), 404);
    sql(
      "revoke execute on function public.reserve_workspace_context(uuid) from authenticated",
    );
    try {
      assert.equal(await visit(path(second)), 503);
      await heading("Workspace temporarily unavailable");
    } finally {
      sql(
        "grant execute on function public.reserve_workspace_context(uuid) to authenticated",
      );
    }
    sql(
      `update auth.sessions set not_after=now()-interval '1 second' where user_id='${b.id}' and oauth_client_id is not null`,
    );
    assert.equal(
      (await page.request.get(app + "/api/workspace/context")).status(),
      401,
    );
    assert.equal((await page.request.get(app + "/api/workspace/tenants/"+second+"/calendar")).status(),401);
    await authenticate(page, b);
    sql(
      `update auth.oauth_consents set revoked_at=now() where user_id='${b.id}'`,
    );
    assert.equal(
      (await page.request.get(app + "/api/workspace/context")).status(),
      401, // Website #35 withdraws the Reserve session identity with consent.
    );
    assert.equal((await page.request.get(app + "/api/workspace/tenants/"+second+"/calendar")).status(),401);
    console.log(
      "PASS lost write response and scoped revision readback, logout during delayed read, Account session expiry, consent withdrawal, database outage",
    );
    console.log(
      "PASS verified selector removal and addition during dirty, pending and uncertain writes; second-tab identity preserved",
    );
    assert.deepEqual(errors, []);
    console.log(
      "PASS", channel,
      browser.version(),
      "two real sign-ins, scoped roles, dirty/pending switches, delayed reads, history, revocation, logout and zero page errors",
    );
  } finally {
    await browser.close();
  }
}
