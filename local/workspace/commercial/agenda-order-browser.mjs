import assert from "node:assert/strict";
import console from "node:console";
import { writeFileSync } from "node:fs";
import { URL } from "node:url";
import { sql, uuid, workerOrigin } from "../../practitioner-schedules/fixture.mjs";
import { startJourneyBrowser } from "./browser.mjs";

export async function qualifyBrowser({ a, client, gateway }, day, views, expected) {
  const session = await startJourneyBrowser(client, gateway);
  try {
    const page = (await session.operator(a.first, a.target)).page;
    const root = workerOrigin + "/app/tenants/" + a.target + "/";
    const button = (name) => page.getByRole("button", { name, exact: true });
    const sort = (name) =>
      page.locator(".agenda-order").getByRole("button", { name: new RegExp("^" + name + "(,|$)") });
    const links = page.locator(".agenda-list a, .cal-agenda .cal-visit a");
    const geometry = [];
    const shot = async (name, fullPage = false) =>
      page.screenshot({ path: ".tmp/sort-" + name + ".png", fullPage });
    const screen = async (view) =>
      page.goto(root + (view === "today" ? "today" : "calendar?view=Agenda&day=" + day));
    async function match(rows, index = 0) {
      const ids = rows.slice(index * 25, index * 25 + 25).map((x) => x.id);
      await page.waitForFunction(
        (values) => {
          const nodes = [
            ...globalThis.document.querySelectorAll(".agenda-list a, .cal-agenda .cal-visit a"),
          ];
          return nodes.length === values.length && nodes.every((l, i) => l.href.includes(values[i]));
        },
        ids,
        { timeout: 18000 },
      );
      assert.ok(
        await page.evaluate(
          () => globalThis.document.documentElement.scrollWidth <= globalThis.innerWidth,
        ),
      );
    }
    async function interact(view, width, side, rows) {
      const link = side === "first" ? links.first() : links.last();
      await link.evaluate(
        (el, side) => el.scrollIntoView({ block: side === "first" ? "center" : "end" }),
        side,
      );
      await link.focus();
      await page.keyboard.press("Tab");
      await page.keyboard.press("Shift+Tab");
      const box = await link.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const nav = globalThis.document.querySelector(".ws-mobile")?.getBoundingClientRect();
        const limit = nav?.height ? nav.top : globalThis.innerHeight;
        return {
          focus: el.matches(":focus-visible"),
          top: r.top,
          bottom: r.bottom,
          limit,
          hit: el.contains(globalThis.document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)),
        };
      });
      geometry.push({ view, width, side, ...box });
      assert.ok(box.focus && box.top >= 0 && box.bottom < box.limit && box.hit, JSON.stringify(box));
      await shot(width + "-" + view + "-" + side);
      const destination = await link.getAttribute("href");
      await page.keyboard.press("Enter");
      await page.waitForURL((u) => u.pathname === new URL(destination, root).pathname);
      await page
        .getByText(/Booking reference ·/)
        .first()
        .waitFor();
      await button("Return to " + (view === "today" ? "Today" : "Calendar")).click();
      await match(rows);
      assert.equal(await sort("Service").getAttribute("aria-label"), "Service, descending");
    }
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 1000 });
      for (const view of ["today", "calendar"]) {
        await screen(view);
        const base = views[view],
          rows = expected(base, "service.desc");
        await match(base);
        const originalURL = new URL(await links.first().getAttribute("href"), root);
        if (view === "today") assert.equal(originalURL.search, "?from=today");
        assert.ok(!originalURL.searchParams.has("sort") && !originalURL.searchParams.has("direction"));
        assert.equal(await sort("Time").getAttribute("aria-pressed"), "true");
        const path =
          "**/api/workspace/tenants/" +
          a.target +
          "/" +
          (view === "today" ? "agenda" : "calendar") +
          "?*";
        const hold = Promise.withResolvers(),
          sent = Promise.withResolvers(),
          done = Promise.withResolvers();
        await page.waitForLoadState("networkidle");
        await page.route(
          path,
          async (route) => {
            const response = await route.fetch();
            sent.resolve(response.headers()["cache-control"]);
            await hold.promise;
            await route.fulfill({ response }).catch(() => {});
            done.resolve();
          },
          { times: 1 },
        );
        await sort("Service").focus();
        await page.keyboard.press("Enter");
        const cache = await sent.promise;
        assert.ok(cache.includes("no-store"));
        assert.equal(await sort("Service").getAttribute("aria-label"), "Service, ascending");
        await page.keyboard.press("Space");
        await match(rows);
        hold.resolve();
        await done.promise;
        await page.waitForLoadState("networkidle");
        await match(rows);
        assert.equal(await sort("Service").getAttribute("aria-label"), "Service, descending");
        await page
          .getByText(/Weekly series .*Exception/)
          .first()
          .waitFor();
        await shot(width + "-" + view + "-ordered", true);
        await interact(view, width, "first", rows);
        await button("Next page").click();
        await match(rows, 1);
        await button("Next page").click();
        await match(rows, 2);
        await button("Previous page").click();
        await match(rows, 1);
        await button("Next page").click();
        await match(rows, 2);
        await interact(view, width, "last", rows);
        await button("Next page").click();
        await match(rows, 1);
        await sort("Customer").click();
        await match(expected(base, "customer.asc"));
        await button("Refresh " + (view === "today" ? "agenda" : "calendar")).click();
        await match(expected(base, "customer.asc"));
        if (view === "today") {
          await button("Next page").click();
          await match(expected(base, "customer.asc"), 1);
          await button("Needs attention").click();
          await match(expected(views.attention, "customer.asc"));
          await button("Upcoming").click();
          await match(expected(views.upcoming, "customer.asc"));
          await page.getByLabel("Location", { exact: true }).selectOption(a.location);
          await match(expected(views.upcoming, "customer.asc"));
        } else {
          await button("Next page").click();
          await match(expected(base, "customer.asc"), 1);
          await page
            .getByRole("combobox", { name: "Practitioner", exact: true })
            .selectOption(a.practitioner);
          await match(
            expected(
              base.filter((x) => x.staffId === a.practitioner),
              "customer.asc",
            ),
          );
          await button("Clear filters").click();
          await match(expected(base, "customer.asc"));
          await button("Next range").click();
          await page.waitForFunction(
            () => globalThis.document.querySelectorAll(".cal-agenda .cal-visit").length === 1,
          );
          await button("Previous range").click();
          await match(expected(base, "customer.asc"));
          for (const v of ["Day", "Week"]) {
            const pending = page.waitForResponse((r) => r.url().includes("/calendar?"));
            await button(v).click();
            const response = await pending;
            const q = new URL(response.url()).searchParams;
            assert.ok(!q.has("sort") && !q.has("boundary"));
            const data = await response.json();
            assert.deepEqual(
              data.items.map((x) => x.id),
              views.today.slice(0, 25).map((x) => x.id),
            );
            await page.locator(".cal-visit").first().waitFor();
            assert.equal(await page.locator(".agenda-order").count(), 0);
          }
        }
        console.log(
          "PASS Edge",
          view,
          width,
          "late response, focus, page 1-2-3-2-3, filters and detail return",
        );
      }
    }

    const membership = uuid(
      sql(
        "select id from reserve.memberships where tenant_id='" +
          uuid(a.target) +
          "' and user_id='" +
          uuid(a.first.id) +
          "'",
      ),
    );
    const role = uuid(
      sql("select role_id from reserve.membership_roles where membership_id='" + membership + "'"),
    );
    for (const view of ["today", "calendar"]) {
      await screen(view);
      await match(views[view]);
      await page.waitForLoadState("networkidle");
      const endpoint = view === "today" ? "agenda" : "calendar";
      const next = () =>
        page.waitForResponse(
          (r) => r.url().includes("/" + endpoint + "?") && r.url().includes("boundary="),
        );
      const request = next();
      sql(
        "begin isolation level serializable;delete from reserve.membership_roles where membership_id='" +
          membership +
          "';commit",
      );
      try {
        await button("Next page").click();
        const denial = await request;
        assert.ok([403, 404].includes(denial.status()), String(denial.status()));
        assert.match(denial.headers()["cache-control"], /no-store/);
        await page
          .getByText(/access is restricted|unavailable|no longer/)
          .first()
          .waitFor({ timeout: 5000 });
        assert.equal(await links.count(), 0);
      } finally {
        sql(
          "begin isolation level serializable;insert into reserve.membership_roles(membership_id,role_id) values('" +
            membership +
            "','" +
            role +
            "');commit",
        );
      }
    }
    console.log("PASS Edge access withdrawal, no-store and stale result clearance in both lists");
    writeFileSync(".tmp/order-geometry.json", JSON.stringify(geometry, null, 2));
  } finally {
    await session.close();
  }
}
