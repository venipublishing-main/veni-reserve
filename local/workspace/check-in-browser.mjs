import assert from "node:assert/strict";
import console from "node:console";
import { join } from "node:path";

// Reuse the signed-in operators and synthetic appointments from the detail journey.
export async function checkInBrowser({
  page,
  first,
  second,
  path,
  out,
  sql,
  authenticate,
  a,
  b,
}) {
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  const candidates = sql(
    `select id from reserve_internal.appointments where tenant_id='${first}' and status='SCHEDULED' order by start_ms,id limit 2`,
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
    await button("Check in").focus();
    assert.ok(
      await button("Check in").evaluate(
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
      path: join(out, "check-in-" + name + ".png"),
      fullPage: true,
    });
  }
  const old = revision(id);
  // No request reached the origin; both actions stay locked even after a reload.
  await page.route(route(id, "check-in"), (r) => r.abort("failed"), {
    times: 1,
  });
  await button("Check in").press("Enter");
  await page.getByText(/outcome unverified/).waitFor();
  await page.reload();
  await button("Review check-in receipt").click();
  await button("Retry original check-in").waitFor();
  assert.equal(await button("Mark confirmed").count(), 0);
  assert.equal(revision(id), old);
  // Lose the retry response after the real commit. Preserve the original key across identities.
  await page.route(
    route(id, "check-in"),
    async (r) => {
      assert.equal((await r.fetch()).status(), 200);
      await r.abort("failed");
    },
    { times: 1 },
  );
  await button("Retry original check-in").click();
  await page.getByText(/outcome unverified/).waitFor();
  assert.equal(revision(id), old + 1);
  await authenticate(page, b);
  await page.goto(path(second));
  assert.equal(await button("Review check-in receipt").count(), 0);
  await authenticate(page, a);
  await open(page, id);
  assert.equal(await button("Mark confirmed").count(), 0);
  // An independent operator action advances confirmation while our receipt remains uncertain.
  txn(
    `update reserve_internal.appointments set confirmation='CONFIRMED',revision=revision+1 where id='${id}'`,
  );
  await button("Review check-in receipt").click();
  await page
    .getByText("Check-in receipt verified at revision " + (old + 1) + ".")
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
    assert.match(await visit.innerText(), /Checked in/i);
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
      button("Check in").click(),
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
    // The losing decision becomes a new explicit action only after the projection refreshes.
    const remaining = (await button("Check in").count())
      ? "Check in"
      : "Mark confirmed";
    await button(remaining).click();
    await page
      .getByText("Revision " + (original + 2) + " · Business operator")
      .waitFor();
    assert.match(
      await page.locator(".detail-header").innerText(),
      /Checked in · Confirmation · Confirmed/i,
    );
  } finally {
    await context.close();
  }
  await page.goto(path(first));
  console.log(
    "PASS check-in Edge/Chromium: three viewports, two-tab mixed decisions, uncertain delivery and reply, identity changes, historical receipt, Today and Calendar",
  );
}
