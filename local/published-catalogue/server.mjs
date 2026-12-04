import { bookingTransport } from "./public-booking.mjs";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { URL, pathToFileURL } from "node:url";
import { setInterval, clearInterval } from "node:timers";
import { performance } from "node:perf_hooks";
import process from "node:process";
import console from "node:console";
import { catalogue, parseSelection } from "./contract.mjs";
import { admission, dayReader, dayRequest } from "./day-reader.mjs";
import { proposals } from "./proposals.mjs";
import { page, unavailable } from "./page.mjs";

const css = readFileSync(new URL("./catalogue.css", import.meta.url), "utf8");
export async function listen(
  key,
  port = 0,
  stack = process.argv[2],
  onTiming,
  now,
  afterCommit,
  createWriter = bookingTransport,
  deliver,
) {
  if (!/^sb_publishable_[A-Za-z0-9_-]+$/.test(key))
    throw Error("Expected the disposable publishable key");
  const enter = admission();
  const reader = dayReader(stack);
  const writer = createWriter(stack, deliver);
  const maintenance = writer?.protected
    ? setInterval(() => writer.cleanup().catch(() => {}), 60000)
    : null;
  maintenance?.unref();
  const drafts = proposals(key, reader, enter, now, writer, afterCommit);
  const server = createServer(
    { maxHeaderSize: 8192, requestTimeout: 3000 },
    async (req, res) => {
      const entered = performance.now();
      const json = req.headers.accept === "application/json";
      res.setHeader("Cache-Control", "no-store, max-age=0");
      res.setHeader("X-Robots-Tag", "noindex, nofollow");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
      res.setHeader(
        "Content-Type",
        json ? "application/json" : "text/html; charset=utf-8",
      );
      function fail(status) {
        res.statusCode = status;
        res.end(json ? '{"error":"unavailable"}' : unavailable());
      }
      let enteringGuest;
      if (writer?.protected) {
        const site =
          /^\/(?:catalogue|proposal)\/([a-z0-9-]{1,63})(?:\?|$)/.exec(
            req.url ?? "",
          )?.[1];
        if (site) {
          try {
            if (
              req.method === "GET" &&
              req.url.startsWith("/proposal/") &&
              req.url.includes("?")
            )
              enteringGuest = writer.guestCookie(site, req.headers.cookie);
            if (!(await writer.traffic(site, enteringGuest?.identity))) {
              res.statusCode = 429;
              res.setHeader("Retry-After", "60");
              return res.end(
                json
                  ? '{"error":"practice_contact"}'
                  : unavailable(
                      site,
                      "Public intake is busy. Contact the practice for assistance.",
                    ),
              );
            }
          } catch {
            return fail(503);
          }
        }
      }
      if (req.url?.startsWith("/proposal/")) {
        if (
          req.headers.host !== "127.0.0.1:" + server.address().port ||
          req.url.length > 512
        )
          return fail(400);
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return drafts.handle(req, res, enteringGuest);
      }
      if (
        req.headers.host !== "127.0.0.1:" + server.address().port ||
        req.method !== "GET" ||
        req.headers["transfer-encoding"] ||
        (req.headers["content-length"] && req.headers["content-length"] !== "0")
      )
        return fail(400);
      if (!req.url || req.url.length > 512) return fail(414);
      if (req.url === "/catalogue.css") {
        res.setHeader("Content-Type", "text/css");
        return res.end(css);
      }
      if (req.url === "/catalogue-history.js") {
        res.setHeader("Content-Type", "application/javascript");
        return res.end(
          "addEventListener('pageshow',e=>{if(e.persisted)location.reload()});addEventListener('submit',e=>{if(e.target.matches('[data-commit]')){e.target.querySelector('button').disabled=true;e.target.querySelector('[role=status]').textContent='Submitting…'}})",
        );
      }
      try {
        const requested = dayRequest(req.url);
        if (requested) {
          const { q } = requested;
          const leave = enter(req.socket.remoteAddress, q.slug);
          if (!leave) {
            res.setHeader("Retry-After", "10");
            return fail(429);
          }
          try {
            const beforeReads = performance.now();
            const day = await reader.read(requested).catch(() => null);
            // New statement after computation catches concurrent withdrawal, expiry and generation changes.
            const dto = await catalogue(key, q);
            const afterReads = performance.now();
            if (!dto) {
              res.statusCode = 404;
              return res.end(
                json ? '{"error":"unavailable"}' : unavailable(q.slug),
              );
            }
            if (!day) res.statusCode = 503;
            const response = json
              ? JSON.stringify(day ?? { error: "unavailable" })
              : page(dto, q.slug, { ...requested, day });
            onTiming?.({
              applicationMs:
                beforeReads - entered + (performance.now() - afterReads),
              readMs: afterReads - beforeReads,
            });
            return res.end(response);
          } finally {
            leave();
          }
        }
        const q = parseSelection(req.url);
        if (!q) return fail(404);
        const dto = await catalogue(key, q);
        if (!dto) return fail(404);
        res.end(json ? JSON.stringify(dto) : page(dto, q.slug));
      } catch {
        fail(404);
      }
    },
  );
  await new Promise((ready, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", ready);
  });
  server.once("close", () => {
    if (maintenance) clearInterval(maintenance);
    drafts.close();
    void writer?.close();
    void reader.close();
  });
  return server;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const stack = process.argv[2];
  if (
    !stack ||
    !readFileSync(join(stack, "supabase/config.toml"), "utf8").includes(
      'project_id = "reserve_m32_local"',
    )
  )
    throw Error("Expected local catalogue stack");
  const key = readFileSync(
    join(stack, "catalogue-publishable-key"),
    "utf8",
  ).trim();
  await listen(key, 5195, stack);
  console.log(
    "Synthetic booking page: http://127.0.0.1:5195/catalogue/alder-clay",
  );
}
