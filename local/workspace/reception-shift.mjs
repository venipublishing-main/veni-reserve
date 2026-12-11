// Four elapsed hours on the synthetic morning desk. Only aggregate timing,
// enrollment and outcome counts leave the browser.
import {
  request as accountRequest,
  signIn,
} from "../practitioner-schedules/fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export async function receptionShift({
  team,
  practice,
  app,
  login,
  dir,
  restart,
  smoke,
}) {
  const start = Date.now(),
    hour = 3600000,
    base = app + "/api/workspace/tenants/" + practice.target + "/";
  const accounts = [practice.owner, practice.first, practice.second];
  const results = {
    minutes: 0,
    activeRounds: 0,
    explicitSignIns: 0,
    bookings: 0,
    matchedReceipts: 0,
    affected: 0,
    cancelled: 0,
    configurationChanges: 0,
    offlineRecoveries: 0,
    restarts: 0,
    reconciledAfterError: 0,
    definitiveRetries: 0,
    contextReadRetries: 0,
    projectionReadRetries: 0,
  };
  async function session(index) {
    const context = () =>
      team[index].request.get(base + "context", {
        headers: { "X-Reserve-Subject": accounts[index].id },
      });
    const started = Date.now();
    let response = await context();
    console.log(
      "Worker context",
      response.status(),
      Date.now() - started,
      response.headers()["server-timing"],
    );
    if (response.status() === 503) {
      results.contextReadRetries++;
      console.log(
        "Shift context dependency unavailable; repeating the read once.",
      );
      await delay(500);
      response = await context();
    }
    if (response.status() === 401) {
      await login(accounts[index], team[index]);
      results.explicitSignIns++;
      response = await context();
    }
    assert.equal(response.status(), 200, "authorized shift context");
    assert.equal((await response.json()).selected.id, practice.target);
  }
  async function request(index, path, input) {
    const started = Date.now();
    const response = await team[index].evaluate(
      async ({ url, subject, input }) => {
        const r = await globalThis.fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Reserve-Subject": subject,
          },
          body: JSON.stringify(input),
        });
        return { status: r.status, data: await r.json() };
      },
      { url: base + path, subject: accounts[index].id, input },
    );
    console.log(
      "Worker",
      path.split("/").at(-1),
      response.status,
      Date.now() - started,
    );
    return response;
  }
  async function post(index, path, input) {
    const readOnly =
      path.endsWith("/receipt") ||
      ["creation/day", "creation/review", "practice/impacts"].includes(path);
    let response = await request(index, path, input);
    for (
      let retry = 0;
      readOnly && [401, 503].includes(response.status) && retry < 2;
      retry++
    ) {
      results.projectionReadRetries++;
      console.log(
        "Shift read recovery",
        JSON.stringify({
          operation: path.split("/").at(-1),
          status: response.status,
          retry: retry + 1,
        }),
      );
      if (response.status === 401) await session(index);
      else await delay(retry === 0 ? 500 : 1500);
      response = await request(index, path, input);
    }
    assert.equal(
      response.status,
      200,
      path.split("/").at(-1) +
        " HTTP " +
        response.status +
        " " +
        (response.data.error ?? ""),
    );
    return response.data;
  }
  async function write(index, path, probe, input) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await request(index, path, input).catch(() => ({
        status: 0,
        data: {},
      }));
      if (result.status === 200) return result.data;
      assert.ok(
        [0, 401, 503].includes(result.status),
        path + " " + result.status,
      );
      await session(index);
      const existing = await post(index, probe, input);
      if (existing.recorded !== false) {
        results.reconciledAfterError++;
        return existing;
      }
      console.log(
        "Shift unrecorded operation",
        JSON.stringify({
          op: path.split("/").at(-1),
          status: result.status,
          attempt: attempt + 1,
        }),
      );
      assert.equal(
        result.status,
        401,
        "Ambiguous dispatch stays pending. Recovery must be receipt-only.",
      );
      if (!attempt) results.definitiveRetries++;
    }
    throw Error(
      "Two original-key attempts were definitively unrecorded for " +
        path.split("/").at(-1),
    );
  }
  async function round(index) {
    for (let i = 0; i < accounts.length; i++) await session(i);
    await team[2].goto(app + "/app/tenants/" + practice.target + "/today");
    const { target, ...ids } = practice.ids;
    assert.equal(target, practice.target);
    const date = new Date(
      Date.parse(practice.date + "T12:00:00Z") + (index + 1) * 86400000,
    )
      .toISOString()
      .slice(0, 10);
    const day = await post(1, "creation/day", { ...ids, on_date: date });
    assert.ok(day.starts.length);
    const offer = { ...ids, start_ms: day.starts[0] },
      review = await post(1, "creation/review", offer);
    const input = {
      ...offer,
      request_key: randomUUID(),
      review: review.review,
    };
    const receipt = await write(
      1,
      "creation/commit",
      "creation/receipt",
      input,
    );
    assert.ok(receipt.appointment_id);
    results.bookings++;
    if (index === 1 || smoke) {
      await team[1].context().setOffline(true);
      await assert.rejects(() => post(1, "creation/receipt", input));
      await team[1].context().setOffline(false);
      results.offlineRecoveries++;
      await restart();
      team[1] = await login(accounts[1]);
      results.restarts++;
    }
    assert.deepEqual(await post(1, "creation/receipt", input), receipt);
    results.matchedReceipts++;
    const exception = {
      entry: randomUUID(),
      practitioner: null,
      location: practice.location,
      on_date: date,
      opens: null,
      closes: null,
      expected: 0,
      cancel: false,
    };
    await post(0, "practice/exception", exception);
    results.configurationChanges++;
    let cursor = null,
      found = false;
    do {
      const batch = await post(2, "practice/impacts", {
        after_start: cursor?.start ?? null,
        after_id: cursor?.id ?? null,
        followups: false,
      });
      found ||= batch.items.some((row) => row.id === receipt.appointment_id);
      cursor = batch.next;
    } while (cursor && !found);
    assert.ok(found, "closure must identify the actual booking");
    results.affected++;
    const cancel = { request_key: randomUUID(), expected: 1, reason: "OTHER" };
    const action = "appointments/" + receipt.appointment_id + "/cancel";
    const changed = await write(2, action, action + "/receipt", cancel);
    assert.equal(changed.revision, 2);
    const recovered = await post(2, action + "/receipt", cancel);
    assert.equal(recovered.revision, changed.revision);
    results.cancelled++;
    await post(0, "practice/exception", {
      ...exception,
      expected: 1,
      cancel: true,
    });
    results.activeRounds++;
    console.log("Synthetic shift active round", JSON.stringify(results));
  }
  for (let index = 0; index < 4; index++) {
    await delay(Math.max(0, start + index * hour - Date.now()));
    await round(index);
    if (smoke) break;
    // Short active checks and a real idle break before the next hour.
    for (let check = 1; check <= 4; check++) {
      await delay(
        Math.max(0, start + index * hour + check * 10 * 60000 - Date.now()),
      );
      await session(1);
      await team[1].reload();
    }
    results.minutes = Math.round((Date.now() - start) / 60000);
    console.log("Synthetic shift progress", JSON.stringify(results));
  }
  if (!smoke) await delay(Math.max(0, start + 4 * hour - Date.now()));
  for (let i = 0; i < accounts.length; i++) await session(i);
  results.minutes = Math.round((Date.now() - start) / 60000);
  const token = await signIn(practice.first);
  const revoked = await accountRequest(
    "/auth/v1/user/oauth/grants?client_id=" + practice.client.client_id,
    { method: "DELETE", headers: { Authorization: "Bearer " + token } },
  );
  assert.equal(revoked.status, 204);
  const denied = await team[1].request.get(base + "context", {
    headers: { "X-Reserve-Subject": practice.first.id },
  });
  assert.ok(
    [401, 403, 404].includes(denied.status()),
    "withdrawn session must lose access",
  );
  results.withdrawalStatus = denied.status();
  await session(2);
  if (smoke) {
    console.log("Short Account control passed", JSON.stringify(results));
    return;
  }
  assert.ok(results.minutes >= 240);
  writeFileSync(
    join(dir, "reception-shift.json"),
    JSON.stringify(results, null, 2),
  );
  console.log("Four-hour synthetic shift passed", JSON.stringify(results));
}
