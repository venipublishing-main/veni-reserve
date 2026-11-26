import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { join } from "node:path";

// Reuse the signed-in operators and synthetic appointments from the detail journey.
export async function lifecycleBrowser({
  page,
  first,
  second,
  path,
  out,
  sql,
  authenticate,
  call,
  setRole,
  a,
  b,
  startService = false,
}) {
  const action = startService ? "Start service" : "Check in";
  const operation = startService ? "start-service" : "check-in";
  const label = startService ? "Service start" : "Check-in";
  const lookup = startService
    ? "Review service start receipt"
    : "Review check-in receipt";
  const retry = startService
    ? "Retry original service start"
    : "Retry original check-in";
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const candidates = sql(
    `select id from reserve_internal.appointments where tenant_id='${first}' and status='${startService ? "CHECKED_IN" : "SCHEDULED"}' order by start_ms,id limit 2`,
  ).split(/\r?\n/);
  assert.equal(candidates.length, 2);
  const [id, racing] = candidates;
  for (const booking of candidates)
    txn(
      `update reserve_internal.appointments set confirmation='PENDING',revision=revision+1 where id='${booking}' and confirmation<>'PENDING'`,
    );
  const open = async (tab, booking) => {
    await tab.goto(path(first, "appointments/" + booking));
    await tab.getByText("Recorded booking terms").waitFor();
  };
  const button = (name, tab = page) =>
    tab.getByRole("button", { name, exact: true });
  const route = (booking, op) => "**/appointments/" + booking + "/" + op;
  const revision = (booking) =>
    Number(
      sql(
        `select revision from reserve_internal.appointments where id='${booking}'`,
      ),
    );
  await open(page, id);
  for (const [name, width, height] of [
    ["desktop", 1280, 860],
    ["tablet", 768, 1024],
    ["mobile", 390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await button(action).focus();
    assert.ok(
      await button(action).evaluate(
        (el) => el === globalThis.document.activeElement,
      ),
    );
    assert.ok(
      await page.evaluate(
        () =>
          globalThis.document.documentElement.scrollWidth <=
          globalThis.innerWidth,
      ),
    );
    await page.screenshot({
      path: join(out, operation + "-" + name + ".png"),
      fullPage: true,
    });
  }
  const old = revision(id);
  // No request reached the origin; both actions stay locked even after a reload.
  await page.route(route(id, operation), (r) => r.abort("failed"), {
    times: 1,
  });
  await button(action).press("Enter");
  await page.getByText(/outcome unverified/).waitFor();
  await page.reload();
  await button(lookup).click();
  await button(retry).waitFor();
  assert.equal(await button("Mark confirmed").count(), 0);
  assert.equal(revision(id), old);
  // Lose the retry response after the real commit. Preserve the original key across identities.
  await page.route(
    route(id, operation),
    async (r) => {
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button(retry).click();
  await page.getByText(/outcome unverified/).waitFor();
  assert.equal(revision(id), old + 1);
  await authenticate(page, b);
  await page.goto(path(second));
  assert.equal(await button(lookup).count(), 0);
  await authenticate(page, a);
  await open(page, id);
  assert.equal(await button("Mark confirmed").count(), 0);
  // An independent operator action advances confirmation while our receipt remains uncertain.
  txn(
    `update reserve_internal.appointments set confirmation='CONFIRMED',revision=revision+1 where id='${id}'`,
  );
  await button(lookup).click();
  await page
    .getByText(label + " receipt verified at revision " + (old + 1) + ".")
    .waitFor();
  await page
    .getByText("Revision " + (old + 2) + " · Business operator")
    .waitFor();
  for (const [surface, selector] of [
    ["today", ".agenda-list li"],
    ["calendar", ".cal-visit"],
  ]) {
    await page.goto(path(first, surface));
    const visit = page
      .locator(selector)
      .filter({ has: page.locator('a[href*="' + id + '"]') });
    await visit.waitFor();
    assert.match(
      await visit.innerText(),
      startService ? /In progress/i : /Checked in/i,
    );
  }

  // Independently signed-in browser contexts can dispatch before either sees a receipt.
  const context = await page
    .context()
    .browser()
    .newContext({ storageState: await page.context().storageState() });
  try {
    const peer = await context.newPage(),
      original = revision(racing);
    await Promise.all([open(peer, racing), open(page, racing)]);
    if (startService) {
      // One tab retains its reviewed revision while the other confirms and reads a newer one.
      await button("Mark confirmed", peer).click();
      await peer
        .getByText("Revision " + (original + 1) + " · Business operator")
        .waitFor();
      const stale = page.waitForResponse((r) =>
        r.url().endsWith("/start-service"),
      );
      await button(action).click();
      assert.equal((await stale).status(), 409);
      await page
        .getByText("Revision " + (original + 1) + " · Business operator")
        .waitFor();
    } else {
      let release;
      const ready = new Promise((resolve) => {
        release = resolve;
      });
      let seen = 0;
      const rendezvous = async (r) => {
        if (++seen === 2) release();
        await ready;
        await r.continue();
      };
      await page.route(route(racing, "check-in"), rendezvous, { times: 1 });
      await peer.route(route(racing, "confirmation"), rendezvous, { times: 1 });
      const responses = Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/check-in")),
        peer.waitForResponse((r) => r.url().endsWith("/confirmation")),
      ]);
      await Promise.all([
        button(action).click(),
        button("Mark confirmed", peer).click(),
      ]);
      assert.deepEqual(
        (await responses).map((r) => r.status()).sort(),
        [200, 409],
      );
      assert.equal(revision(racing), original + 1);
      await Promise.all(
        [page, peer].map((tab) =>
          tab
            .getByText("Revision " + (original + 1) + " · Business operator")
            .waitFor(),
        ),
      );
    }
    // The losing decision becomes a new explicit action only after the projection refreshes.
    const remaining = (await button(action).count())
      ? action
      : "Mark confirmed";
    await button(remaining).click();
    await page
      .getByText("Revision " + (original + 2) + " · Business operator")
      .waitFor();
    assert.match(
      await page.locator(".detail-header").innerText(),
      startService
        ? /In progress · Confirmation · Confirmed/i
        : /Checked in · Confirmation · Confirmed/i,
    );
  } finally {
    await context.close();
  }
  if (startService) {
    // Restore an actual M6.6 device journal after the Appointment has advanced.
    const receipt = JSON.parse(
      sql(
        `select jsonb_build_object('booking',r.appointment_id,'request_key',r.request_key,'expected',r.revision-1) from reserve_internal.appointment_mutation_receipts r join reserve_internal.appointments a on a.id=r.appointment_id where a.tenant_id='${first}' and r.actor_user_id='${a.id}' and r.operation='status_changed' and r.fingerprint->>-1='CHECKED_IN' and a.revision>r.revision order by (a.status='IN_PROGRESS') desc limit 1`,
      ),
    );
    const { booking, request_key, expected } = receipt;
    await page.evaluate(
      ({ scope, request_key, expected }) => {
        globalThis.localStorage.setItem(
          scope + request_key,
          JSON.stringify({ request_key, expected }),
        );
      },
      {
        scope: ["reserve", "check-in", a.id, first, booking, ""].join("."),
        request_key,
        expected,
      },
    );
    await open(page, booking);
    assert.equal(await button("Start service").count(), 0);
    const latest = revision(booking);
    await button("Review check-in receipt").click();
    await page
      .getByText(
        "Check-in receipt verified at revision " + (expected + 1) + ".",
      )
      .waitFor();
    await page
      .getByText("Revision " + latest + " · Business operator")
      .waitFor();
    assert.ok(latest > expected + 1);

    // A different tenant's Reception user can check in the public visit.
    // After Admin starts it, Staff authority cannot recover that committed decision.
    const publicId = sql(
      `select id from reserve_internal.appointments where tenant_id='${second}' and booking_source='PUBLIC_BOOKING' and status='SCHEDULED' and confirmation='CONFIRMED' limit 1`,
    );
    const endpoint = "tenants/" + second + "/appointments/" + publicId;
    const arrival = await call(a, endpoint + "/check-in", "POST", {
      expected: revision(publicId),
      request_key: randomUUID(),
    });
    assert.equal(arrival.status, 200);
    setRole(2);
    await page.goto(path(second, "appointments/" + publicId));
    let startDecision;
    await page.route(
      route(publicId, operation),
      async (r) => {
        startDecision = r.request().postDataJSON();
        assert.equal((await r.fetch()).status(), 200);
        await r.abort("failed");
      },
      { times: 1 },
    );
    await button(action).click();
    await page.getByText(/outcome unverified/).waitFor();
    setRole(4);
    for (const suffix of ["/start-service", "/start-service/receipt"])
      assert.equal(
        (await call(a, endpoint + suffix, "POST", startDecision)).status,
        403,
      );
    setRole(3);
    await page.reload();
    await button(lookup).click();
    await page
      .getByText(
        "Service start receipt verified at revision " +
          (startDecision.expected + 1) +
          ".",
      )
      .waitFor();
  }
  await page.goto(path(first));
  console.log(
    "PASS " +
      operation +
      " Edge/Chromium: three viewports, two-tab mixed decisions, uncertain delivery and reply, identity changes, historical receipt, Today and Calendar",
  );
}
