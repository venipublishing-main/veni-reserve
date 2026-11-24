import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { URLSearchParams } from "node:url";
import { performance } from "node:perf_hooks";
import console from "node:console";
import { listen } from "./server.mjs";
import { keyFile, decision } from "./fixture.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";

export async function commitHttp(f, ids) {
  const key = readFileSync(keyFile, "utf8"),
    stack = dirname(keyFile);
  let drop = false,
    server = await listen(key, 0, stack, undefined, undefined, () => {
      if (drop) {
        drop = false;
        return true;
      }
      return false;
    });
  const port = server.address().port,
    base = "http://127.0.0.1:" + port,
    path = "/proposal/alder-clay";
  const stop = async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  };
  const date = new Date(
    Date.parse(futureMonday() + "T12:00:00Z") + 28 * 86400000,
  )
    .toISOString()
    .slice(0, 10);
  const publicArgs = new URLSearchParams({
    version: f.version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    date,
  });
  const count = () =>
    Number(
      sql(
        `select count(*) from reserve_internal.public_booking_receipts where tenant_id='${f.target}'`,
      ),
    );
  async function review(start) {
    const jar = new Map();
    let html = "",
      nonce;
    async function req(route = path, fields = null, headers = {}) {
      const method = fields ? "POST" : "GET";
      const response = await globalThis.fetch(base + route, {
        redirect: "manual",
        method,
        headers: {
          // The restart test must reconnect to the new listener on the same port.
          connection: "close",
          cookie: [...jar.values()].join("; "),
          ...(fields
            ? {
                origin: base,
                "content-type": "application/x-www-form-urlencoded",
              }
            : {}),
          ...headers,
        },
        body: fields ? new URLSearchParams(fields).toString() : undefined,
      });
      for (const c of response.headers.getSetCookie()) {
        const pair = c.split(";")[0];
        jar.set(pair.split("=")[0], pair);
      }
      html = await response.text();
      assert.match(response.headers.get("cache-control"), /no-store/);
      assert.equal(response.headers.get("referrer-policy"), "no-referrer");
      nonce = html.match(/name="nonce" value="([0-9a-f]{64})"/)?.[1];
      return response;
    }
    async function advance(action, fields) {
      assert.equal((await req(path, { action, nonce, ...fields })).status, 303);
      assert.equal((await req()).status, 200);
    }
    assert.equal(
      (await req(path + "?" + publicArgs + "&start=" + start)).status,
      303,
    );
    assert.equal((await req()).status, 200);
    await advance("details", {
      mode: "self",
      first: "Ash",
      last: "Clay",
      email: "ash@example.invalid",
    });
    const fields = {};
    for (const [name, value] of [
      ["material", "clay"],
      ["terms", "yes"],
      ["privacy", "yes"],
      ["marketing", "no"],
    ]) {
      const k = html.match(
        new RegExp('name="(item_' + ids[name] + '_[0-9]+)"'),
      )?.[1];
      assert(k);
      fields[k] = value;
    }
    await advance("questions", fields);
    const proof = html.match(
      /data-commit><input type="hidden" name="nonce" value="([a-f0-9]{64})"/,
    )?.[1];
    assert(proof);
    assert(!html.includes(jar.get("reserve_recovery").split(".")[1]));
    return {
      req,
      book: (headers) => req(path, { action: "book", nonce: proof }, headers),
      jar,
      html: () => html,
    };
  }
  const starts = async () => {
    const response = await globalThis.fetch(
      base + "/catalogue/alder-clay?" + publicArgs,
      { headers: { Accept: "application/json", connection: "close" } },
    );
    assert.equal(response.status, 200);
    return (await response.json()).starts;
  };
  try {
    const previous = count(),
      start = (await starts())[0];
    const a = await review(start),
      b = await review(start);
    assert.equal(count(), previous);
    assert.equal(
      (await a.book({ origin: "https://example.invalid" })).status,
      403,
    );
    const began = performance.now();
    const responses = await Promise.all([a.book(), b.book()]);
    assert(responses.every((r) => r.status === 303));
    assert.equal(count(), previous + 1);
    const winner = responses[0].headers.get("location") === path ? a : b,
      loser = winner === a ? b : a;
    await winner.req();
    assert.match(winner.html(), /Appointment booked/);
    const ref = winner.html().match(/VR-[A-F0-9]{20}/)[0];
    const elapsed = Math.round(performance.now() - began);
    assert(
      responses[winner === a ? 1 : 0].headers
        .get("location")
        .includes("#time-unavailable"),
    );
    assert.equal(
      (await loser.req(path, { action: "book", nonce: "0".repeat(64) })).status,
      403,
    );
    assert(
      !(
        await globalThis.fetch(base + path, {
          headers: { cookie: "reserve_recovery=" + ref, connection: "close" },
        })
      ).ok,
    );
    await winner.req();
    assert(winner.html().includes(ref));
    assert.equal(count(), previous + 1);
    const next = await review((await starts())[0]);
    drop = true;
    await assert.rejects(next.book());
    assert.equal(count(), previous + 2);
    await stop();
    server = await listen(key, port, stack);
    next.jar.delete("reserve_proposal");
    decision(f.target, { revoked_at: "2020-01-02T00:00Z" });
    await next.req();
    assert.match(next.html(), /Appointment booked/);
    assert(!next.html().includes(ref));
    assert.equal(count(), previous + 2);
    console.log(
      "PASS independent HTTP principals competing, stale redirect, same receipt after dropped response and process restart, distinct scoped recovery under revocation; POST through confirmation",
      elapsed,
      "ms",
    );
  } finally {
    decision(f.target);
    await stop();
  }
}
