import console from "node:console";
import { createServer } from "node:http";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve, extname } from "node:path";
import { URL } from "node:url";

// Transport bindings for the disposable browser only. Serve the pinned Website pages verbatim.
// GoTrue validates the real session, registered callback, consent and PKCE verifier.
import {workerOrigin} from "../practitioner-schedules/fixture.mjs";
const address = new URL(workerOrigin);
address.port = String(Number(address.port) + 1);
const site = address.origin,
  gateway = "https://api.reserve-rehearsal.invalid";
const websiteCommit = "6678951395e3fec86b5eaf8103df342cbd1ee57d";
const assets = new Map();
function pinnedAsset(website, path) {
  const key = website + "@" + websiteCommit + ":" + path;
  if (!assets.has(key))
    assets.set(
      key,
      execFileSync("git", ["-C", website, "show", websiteCommit + ":" + path]),
    );
  return assets.get(key);
}
// Chromium follows a multi-hop HTTP redirect before Playwright routes run again.
// Serve the landing HTML on the same loopback origin registered with disposable GoTrue.
export async function startAccount(website) {
  const server = createServer((req, res) => {
    const url = new URL(req.url, site);
    if (
      req.headers.host !== address.host ||
      req.method !== "GET" ||
      !["/account/authorize/", "/account/sign-in/", "/account/register/", "/account/"].includes(
        url.pathname,
      )
    ) {
      res.writeHead(404);
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "cache-control": "no-store",
    });
    res.end(pinnedAsset(website, url.pathname.slice(1) + "index.html"));
  });
  await new Promise((accept, reject) => {
    server.once("error", reject);
    server.listen(Number(address.port), "127.0.0.1", accept);
  });
  return server;
}
// Playwright includes request headers in thrown transport errors. Return a
// failed HTTP response to the browser without retaining OAuth request details.
async function forwardAccount(route, options, headers = {}) {
  let response;
  try {
    response = await route.fetch({...options,maxRedirects:0});
  } catch {
    console.warn("Disposable Account upstream transport failure");
    return route.fulfill({status:502,contentType:"text/plain",headers,body:"Account transport unavailable"});
  }
  if(!response.ok() && response.status() >= 400)
    console.log("Disposable Account upstream HTTP",response.status());
  return route.fulfill({response,headers:{...response.headers(),...headers}});
}

export async function bindAccount(ctx, website, provider, clientId, app) {
  assert.equal(
    execFileSync("git", ["-C", website, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim(),
    "6678951395e3fec86b5eaf8103df342cbd1ee57d",
  );
  assert.match(provider.origin, /^http:\/\/(?:127\.0\.0\.1:\d+|127\.0\.0\.2:(?:56821|57021|57121))$/);
  const allowed = new Set([
    "/account/authorize/",
    "/account/sign-in/",
    "/account/register/",
    "/account/",
    "/assets/js/site.js",
    "/assets/js/veni-account.js",
    "/assets/js/veni-oauth-contract.mjs",
    "/assets/js/veni-oauth-consent.mjs",
  ]);
  await ctx.route("**/*", async (route) => {
    const req = route.request(),
      url = new URL(req.url());
    if (url.origin === gateway) {
      if (
        !["/auth/v1/", "/rest/v1/"].some((p) => url.pathname.startsWith(p)) ||
        (await req.allHeaders()).origin !== site
      )
        return route.abort();
      const cors = {
        "access-control-allow-origin": site,
        "access-control-allow-methods": "GET,POST,OPTIONS",
        "access-control-allow-headers":
          req.headers()["access-control-request-headers"] ??
          "authorization,apikey,content-type,x-client-info",
        vary: "Origin",
      };
      if (req.method() === "OPTIONS")
        return route.fulfill({ status: 204, headers: cors });
      return forwardAccount(route,{
        url:provider.transportOrigin+url.pathname+url.search,
        headers:await req.allHeaders()
      },cors);
    }
    if (url.origin === site) {
      if (url.pathname === "/assets/js/supabase-config.js")
        return route.fulfill({
          contentType: "text/javascript",
          body:
            "window.VENI_SUPABASE=" +
            JSON.stringify({
              url: gateway,
              publishableKey: provider.publishableKey,
            }),
        });
      if (url.pathname === "/assets/js/veni-oauth-clients.js")
        return route.fulfill({
          contentType: "text/javascript",
          body:
            "window.VENI_OAUTH_ALLOWED_CLIENTS=" +
            JSON.stringify([
              {
                app: "reserve-local",
                clientId,
                label: "Synthetic Reserve",
                redirectUris: [app + "/auth/veni/callback"],
                allowedScopes: ["email"],
              },
            ]),
        });
      if (!allowed.has(url.pathname))
        return route.fulfill({ status: 404, body: "" });
      const file =
        url.pathname.slice(1) +
        (url.pathname.endsWith("/") ? "index.html" : "");
      return route.fulfill({
        contentType:
          extname(file) === ".html" ? "text/html" : "text/javascript",
        body: pinnedAsset(website, file),
      });
    }
    if (
      url.hostname === "cdn.jsdelivr.net" &&
      /^\/npm\/@supabase\/supabase-js@2(?:\.119\.0)?$/.test(url.pathname)
    )
      return route.fulfill({
        contentType: "text/javascript",
        body: readFileSync(
          resolve(
            ".tmp/edge/node_modules/@supabase/supabase-js/dist/umd/supabase.js",
          ),
        ),
      });

    if (url.origin === provider.origin && provider.transportOrigin !== provider.origin) {
      return forwardAccount(route,{url:provider.transportOrigin+url.pathname+url.search});
    }
    if (url.origin === app || url.origin === provider.origin || url.origin === provider.transportOrigin)
      return route.continue();
    return route.abort();
  });
}
export async function interactiveLogin(page, account, app, provider) {
  if (provider?.origin !== provider?.transportOrigin) {
    // Edge follows redirects below the request-routing layer. Keep the real
    // transaction cookie in this browser context and change only the TCP host
    // of the final GET to the same disposable GoTrue gateway.
    const login = await page.request.get(app+"/login",{maxRedirects:0});
    const begin = new URL(login.headers().location,app);
    assert.equal(begin.origin,app);
    const start = await page.request.get(begin.href,{maxRedirects:0});
    const authorize = new URL(start.headers().location);
    assert.equal(authorize.origin,provider.origin);
    assert.equal(authorize.pathname,"/auth/v1/oauth/authorize");
    await page.goto(provider.transportOrigin+authorize.pathname+authorize.search);
  } else {
    await page.goto(app + "/login");
  }
  const form = page.locator("[data-sign-in-form]"),
    allow = page.getByRole("button", { name: "Allow connection" });
  const returned = () =>
    page.waitForURL((u) => u.origin === app && u.pathname.startsWith("/app"), {
      timeout: 40000,
    });
  try {
    await Promise.race([form.waitFor(), allow.waitFor(), returned()]);
  } catch {
    throw Error(
      "Interactive Account stopped at " +
        new URL(page.url()).pathname +
        " (" +
        (await page.locator("[data-oauth-status]").count()) +
        " consent status elements)",
    );
  }
  if (await form.isVisible()) {
    await page.getByLabel("Email address").fill(account.credentials.email);
    await page
      .getByLabel("Password", { exact: true })
      .fill(account.credentials.password);
    await form.getByRole("button", { name: "Sign in" }).click();
  }
  try {
    await Promise.race([allow.waitFor(), returned()]);
  } catch {
    const el = page.locator("[data-oauth-status]");
    throw Error(
      "Interactive consent stopped at " +
        new URL(page.url()).pathname +
        " " +
        ((await el.count()) ? await el.innerText() : ""),
    );
  }
  if (await allow.isVisible()) await allow.click();
  await returned();
}
