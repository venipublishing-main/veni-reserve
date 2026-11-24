import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { URLSearchParams } from "node:url";
import { performance } from "node:perf_hooks";
import console from "node:console";
import { listen } from "./server.mjs";
import { keyFile, decision } from "./fixture.mjs";
import { snapshot } from "./form-upgrade.mjs";
import { futureMonday } from "./proposal-acceptance.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";

export function publicClient(base, publicArgs, ids) {
  const path = "/proposal/alder-clay";
  async function review(start, jar = new Map()) {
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
        const name = pair.split("=")[0];
        if (/Max-Age=0(?:;|$)/i.test(c)) jar.delete(name);
        else jar.set(name, pair);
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
      if (!k && name === "material" && !html.includes("item_" + ids.material))
        continue;
      assert(k);
      fields[k] = value;
    }
    await advance("questions", fields);
    const proof = html.match(
      /data-commit><input type="hidden" name="nonce" value="([a-f0-9]{64})"/,
    )?.[1];
    assert(proof);
    assert(!html.includes(jar.get("reserve_recovery").split(".")[1]));
    const editNonce = html.match(
      /autocomplete="off"><input type="hidden" name="nonce" value="([a-f0-9]{64})"/,
    )?.[1];
    assert(editNonce);
    return {
      req,
      change: (action) => req(path, { action, nonce: editNonce }),
      replace: (time) => req(path + "?" + publicArgs + "&start=" + time),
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
  return { review, starts };
}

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
  const { review, starts } = publicClient(base, publicArgs, ids);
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
    const operational = [
      "customers",
      "customer_profiles",
      "public_booking_principals",
      "appointments",
      "booking_participants",
      "booking_people_context",
      "booking_answers",
      "booking_consent_evidence",
      "appointment_history",
      "public_booking_receipts",
      "appointment_outbox",
    ].map((name) => "reserve_internal." + name);
    const committedRows = snapshot(operational);
    await stop();
    server = await listen(key, port, stack);
    next.jar.delete("reserve_proposal");
    decision(f.target, { revoked_at: "2020-01-02T00:00Z" });
    const orphan = await loser.req(
      path + "?" + publicArgs + "&start=" + start,
      null,
      { cookie: loser.jar.get("reserve_recovery") },
    );
    assert.equal(orphan.status, 202);
    assert.match(loser.html(), /Check booking status/);
    assert.deepEqual(orphan.headers.getSetCookie(), []);
    const originalCookie = next.jar.get("reserve_recovery");
    const abandoned = await next.change("abandon");
    assert.equal(abandoned.status, 303);
    assert.equal(abandoned.headers.get("location"), path);
    assert.equal(next.jar.get("reserve_recovery"), originalCookie);
    await next.req();
    assert.match(next.html(), /Appointment booked/);
    assert(!next.html().includes(ref));
    const nonce = next
      .html()
      .match(
        /value="again"><input type="hidden" name="nonce" value="([a-f0-9]{64})"/,
      )[1];
    const denied = await next.req(path, { action: "again", nonce });
    assert.equal(denied.status, 409);
    assert.deepEqual(denied.headers.getSetCookie(), []);
    assert.match(next.html(), /New bookings are currently unavailable/);
    assert.equal(next.jar.get("reserve_recovery"), originalCookie);
    assert.equal(snapshot(operational), committedRows);
    assert.equal(count(), previous + 2);
    console.log(
      "PASS independent HTTP principals competing, stale redirect, same receipt after dropped response and process restart, discard reconciles committed operational rows under revocation; POST through confirmation",
      elapsed,
      "ms",
    );
  } finally {
    decision(f.target);
    await stop();
  }
}
