import assert from "node:assert/strict";
import console from "node:console";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { randomUUID } from "node:crypto";
import { URLSearchParams } from "node:url";
import { keyFile, slug, approve, decision } from "./fixture.mjs";
import { sql, rpc } from "../practitioner-schedules/fixture.mjs";
import { committed } from "../practitioner-schedules/engine-fixture.mjs";
import { submitOperatorBooking } from "../../app/lib/operator-booking.server.ts";
import { listen } from "./server.mjs";
import { revise } from "./form-fixture.mjs";
import { domainProof } from "./form-domain.mjs";
import { snapshot, relations } from "./form-upgrade.mjs";
import { dayReader } from "./day-reader.mjs";

export function futureMonday() {
  const date = new Date();
  date.setUTCHours(12, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() + ((8 - date.getUTCDay()) % 7) + 14);
  return date.toISOString().slice(0, 10);
}
export async function takeTime(f, start) {
  return committed(
    await submitOperatorBooking(
      (args) => rpc(f.token, "create_operator_appointment", args),
      {
        target: f.target,
        service: f.wheel,
        location: f.river,
        practitioner: f.mara,
        customer: f.customer,
        selection: "NAMED",
        start_ms: start,
        request_key: randomUUID(),
      },
    ),
  ).appointment_id;
}
export async function proposalAcceptance(f, foreign, ids) {
  await domainProof(f, foreign, ids);
  const key = readFileSync(keyFile, "utf8"),
    stack = dirname(keyFile),
    tables = relations(),
    reader = dayReader(stack);
  const clean = "/proposal/" + slug;
  const details = {
    mode: "self",
    first: "Ash",
    last: "Clay",
    email: "ash@example.invalid",
  };
  const fields = Object.fromEntries(
    Object.entries(ids).map(([k, id]) => [k, "item_" + id + "_1"]),
  );
  const choices = {
    [fields.material]: "clay",
    [fields.terms]: "yes",
    [fields.privacy]: "yes",
    [fields.marketing]: "no",
  };
  const q = () => ({
    slug,
    version: f.version,
    service: f.wheel,
    location: f.river,
    staff: f.mara,
    automatic: false,
  });
  const date = futureMonday();
  let checks = 0,
    clock = Date.now();
  async function run(label, fn) {
    const server = await listen(key, 0, stack, undefined, () => clock);
    const origin = "http://127.0.0.1:" + server.address().port;
    let cookie = "",
      html = "",
      nonce = "";
    async function get(path = clean, extra = {}) {
      const res = await globalThis.fetch(origin + path, {
        redirect: "manual",
        headers: { cookie, ...extra },
      });
      assert.equal(res.headers.get("referrer-policy"), "no-referrer");
      assert.match(res.headers.get("cache-control"), /no-store/);
      if (res.headers.has("set-cookie")) {
        const c = res.headers.get("set-cookie");
        assert.match(c, /HttpOnly; SameSite=Strict/);
        cookie = c.split(";")[0];
      }
      html = await res.text();
      nonce = html.match(/name="nonce" value="([0-9a-f]{64})"/)?.[1];
      return res;
    }
    async function enter(service = f.wheel) {
      const route = { ...q(), service };
      const day = await reader.read({ q: route, date });
      assert.ok(day?.starts.length, "Expected a synthetic future day");
      const start = day.starts[0];
      const path =
        clean +
        "?" +
        new URLSearchParams({
          version: f.version,
          service,
          location: f.river,
          staff: f.mara,
          date,
          start,
        });
      const res = await get(path);
      assert.equal(res.status, 303);
      assert.equal(res.headers.get("location"), clean);
      assert.equal((await get()).status, 200);
      return start;
    }
    async function post(action, values = {}, headers = {}, follow = true) {
      const res = await globalThis.fetch(origin + clean, {
        method: "POST",
        redirect: "manual",
        headers: {
          cookie,
          origin,
          "content-type": "application/x-www-form-urlencoded",
          ...headers,
        },
        body: new URLSearchParams({ action, nonce, ...values }).toString(),
      });
      if (follow) {
        assert.equal(res.status, 303);
        assert.equal(res.headers.get("location"), clean);
        assert.equal((await get()).status, 200);
      }
      return res;
    }
    try {
      await fn({ enter, get, post, html: () => html, origin });
      checks++;
      console.log("PASS proposal", label);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  }
  try {
    const baseline = snapshot(tables);
    await run(
      "explicit self review, refusal, refresh, back, marketing opt-in and abandon preserve every operational row",
      async ({ enter, get, post, html }) => {
        await enter();
        assert.match(html(), /Customer details/);
        assert.equal(snapshot(tables), baseline);
        await post("details", details);
        assert(!html().includes("checked"));
        assert.equal(snapshot(tables), baseline);
        await post("questions", { [fields.material]: "clay" });
        assert.match(html(), /role="alert"/);
        await post("questions", choices);
        assert.match(
          html(),
          /No Appointment has been made, and the selected time is not reserved/,
        );
        assert.match(html(), /Declined/);
        assert.match(html(), /ash@example.invalid/);
        assert.equal(snapshot(tables), baseline);
        await get();
        assert.match(html(), /Review your booking information/);
        await post("editQuestions");
        await post("questions", { ...choices, [fields.marketing]: "yes" });
        assert.equal(snapshot(tables), baseline);
        const calendarPath =
          "/catalogue/" +
          slug +
          "?" +
          new URLSearchParams({
            version: f.version,
            service: f.wheel,
            location: f.river,
            staff: f.mara,
            date,
          });
        assert.equal((await get(calendarPath)).status, 200);
        assert.equal(snapshot(tables), baseline);
        await get();
        await post("editDetails");
        assert.match(html(), /value="Ash"/);
        const abandoned = await post("abandon", {}, {}, false);
        assert.equal(abandoned.status, 303);
        assert.equal((await get()).status, 410);
        assert.equal(snapshot(tables), baseline);
      },
    );
    await run(
      "independent sessions, origin, nonce, body and context validation, expiry",
      async ({ enter, get, post, html }) => {
        await enter();
        assert.equal((await get(clean, { cookie: "" })).status, 410);
        await get();
        assert.equal(
          (
            await post(
              "details",
              details,
              { origin: "http://example.invalid" },
              false,
            )
          ).status,
          403,
        );
        assert.equal(
          (await post("details", details, { origin: "null" }, false)).status,
          403,
        );
        assert.equal(
          (await post("details", { ...details, nonce: "unrelated" }, {}, false))
            .status,
          403,
        );
        assert.equal(
          (
            await post(
              "details",
              { ...details, email: "x".repeat(17000) },
              {},
              false,
            )
          ).status,
          400,
        );
        await post("details", { ...details, unexpected: "private-value" });
        assert.match(html(), /unexpected field/);
        assert(!html().includes("private-value"));
        assert.equal((await get("/proposal/another-studio")).status, 403);
        await get();
        await post("details", details);
        clock += 600001;
        assert.equal((await get()).status, 410);
        assert.equal(snapshot(tables), baseline);
      },
    );
    await run(
      "on-behalf, type and scope validation, service-specific answers and live policy revision",
      async ({ enter, post, get, html }) => {
        await enter();
        await post("details", {
          ...details,
          mode: "other",
          relationship: "carer",
          participantFirst: "Jo",
          participantLast: "Clay",
        });
        await post("questions", { ...choices, [fields.material]: "invalid" });
        assert.match(html(), /available options/);
        await post("questions", {
          ...choices,
          ["item_" + foreign.target + "_1"]: "yes",
        });
        assert.match(html(), /unexpected field/);
        await post("questions", choices);
        assert.match(html(), /Jo Clay/);
        assert.match(html(), /carer/);
        revise(f, ids.privacy);
        await get();
        assert.match(html(), /requirements changed/);
        assert.doesNotMatch(
          html(),
          new RegExp('name="item_' + ids.privacy + '_2" value="yes" checked'),
        );
        await enter(f.hand);
        assert.match(html(), /value="Jo"/);
        await post("details", {
          ...details,
          mode: "other",
          relationship: "carer",
          participantFirst: "Jo",
          participantLast: "Clay",
        });
        assert(!html().includes(ids.material));
        await post("questions", choices);
        assert.match(html(), /unexpected field/);
      },
    );
    await run(
      "archived and internal requirements, no applicable questions and disabled on-behalf",
      async ({ enter, post, html }) => {
        sql(`update reserve_internal.booking_form_settings set allow_on_behalf=false where tenant_id='${f.target}';
      update reserve_internal.booking_form_items set archived=true where id='${ids.notes}';
      update reserve_internal.booking_form_items set customer_visible=false where id='${ids.material}'`);
        try {
          await enter();
          assert(!html().includes("Another person"));
          await post("details", { ...details, mode: "other" });
          assert.match(html(), /available booking arrangement/);
          await post("details", details);
          assert(!html().includes(ids.notes));
          assert(!html().includes(ids.material));
        } finally {
          sql(`update reserve_internal.booking_form_settings set allow_on_behalf=true where tenant_id='${f.target}';
      update reserve_internal.booking_form_items set archived=false where id='${ids.notes}';
      update reserve_internal.booking_form_items set customer_visible=true where id='${ids.material}'`);
        }
      },
    );
    await run(
      "operator collision, refresh, safe re-entry and exact-revision retention",
      async ({ enter, get, post, html }) => {
        const start = await enter();
        await post("details", details);
        const current = { ...choices };
        delete current[fields.privacy];
        current["item_" + ids.privacy + "_2"] = "yes";
        await post("questions", current);
        assert.match(html(), /Review your booking information/);
        await takeTime(f, start);
        const stale = await get();
        assert.equal(stale.status, 303);
        assert(!stale.headers.get("location").includes("start="));
        assert.notEqual(await enter(), start);
        assert.match(html(), /ash@example.invalid/);
        await post("details", details);
        assert.match(
          html(),
          new RegExp('name="' + fields.material + '" value="clay" checked'),
        );
        assert.match(
          html(),
          new RegExp('name="' + fields.terms + '" value="yes" checked'),
        );
      },
    );
    await run(
      "all question shapes at the HTTP boundary and stale question revision",
      async ({ enter, post, get, html }) => {
        const defs = [
          ["long_text", {}, "Studio session"],
          [
            "multiple_choice",
            {
              options: [
                { id: "one", label: "One" },
                { id: "two", label: "Two" },
              ],
              maxSelections: 1,
            },
            "one",
          ],
          ["yes_no", {}, "no"],
          ["number", { min: 1, max: 4 }, "3"],
          ["date", { min: "2028-01-01" }, "2028-02-29"],
          ["acknowledgement", {}, "yes"],
        ];
        const extra = {};
        const itemIds = [];
        for (const [kind, rules, value] of defs) {
          const id = randomUUID();
          itemIds.push(id);
          extra["item_" + id + "_1"] = value;
          sql(`begin;insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${f.target}','${id}','question',true);
       insert into reserve_internal.booking_form_revisions values('${f.target}','${id}','question',1,null,null,'${kind}','Synthetic ${kind}',true,'${JSON.stringify(rules)}');
       update reserve_internal.booking_form_items set published_revision=1 where id='${id}';commit`);
        }
        const current = { ...choices, ...extra };
        delete current[fields.privacy];
        current["item_" + ids.privacy + "_2"] = "yes";
        await enter();
        await post("details", details);
        for (const [index, bad] of [
          [0, "x".repeat(1201)],
          [1, "foreign"],
          [3, "NaN"],
          [4, "2028-02-31"],
          [5, "no"],
        ]) {
          await post("questions", {
            ...current,
            ["item_" + itemIds[index] + "_1"]: bad,
          });
          assert.match(html(), /role="alert"/);
        }
        await post("questions", current);
        assert.match(html(), /Review your booking information/);
        revise(f, ids.material);
        await get();
        assert.match(html(), /requirements changed/);
        assert(!html().includes(fields.material));
        assert.match(
          html(),
          new RegExp('name="' + fields.terms + '" value="yes" checked'),
        );
        sql(
          `update reserve_internal.booking_form_items set archived=true where tenant_id='${f.target}' and id in (${itemIds.map((id) => "'" + id + "'").join(",")})`,
        );
      },
    );
    await run(
      "replacing the contact requirement clears previous choices",
      async ({ enter, post, get, html }) => {
        await enter();
        await post("details", details);
        await post("questions", {
          ["item_" + ids.material + "_2"]: "clay",
          ["item_" + ids.privacy + "_2"]: "yes",
          [fields.terms]: "yes",
          [fields.marketing]: "yes",
        });
        assert.match(html(), /Review your booking information/);
        sql(
          `update reserve_internal.booking_form_settings set destination_kind='telephone' where tenant_id='${f.target}'`,
        );
        try {
          await get();
          assert.match(html(), /Customer details/);
          await post("details", {
            first: "River",
            last: "Clay",
            mode: "self",
            telephone: "+27115550123",
          });
          assert.match(html(), /Questions and acknowledgements/);
          assert(!html().includes("checked"));
        } finally {
          sql(
            `update reserve_internal.booking_form_settings set destination_kind='email' where tenant_id='${f.target}'`,
          );
        }
      },
    );
    await run(
      "unsupported required rules fail closed",
      async ({ enter, get }) => {
        await enter();
        const id = randomUUID();
        sql(`begin;insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${f.target}','${id}','question',true);
     insert into reserve_internal.booking_form_revisions values('${f.target}','${id}','question',1,null,null,'short_text','Synthetic future rule',true,'{"unsupported":true}');
     update reserve_internal.booking_form_items set published_revision=1 where id='${id}';commit`);
        try {
          assert.equal((await get()).status, 404);
          assert.equal((await get()).status, 410);
        } finally {
          sql(
            `update reserve_internal.booking_form_items set archived=true where id='${id}'`,
          );
        }
      },
    );
    for (const state of ["revoked", "expired", "unavailable", "withdrawn"])
      await run(
        state + " authority denies and clears the draft",
        async ({ enter, get, post }) => {
          await enter();
          await post("details", details);
          if (state === "withdrawn")
            sql(
              `delete from reserve_sample.publication where tenant_id='${f.target}'`,
            );
          else if (state === "revoked")
            decision(f.target, { revoked_at: "2020-01-02T00:00Z" });
          else if (state === "expired")
            decision(f.target, { expires_at: "2021-01-01T00:00Z" });
          else
            sql(
              "revoke execute on function reserve_internal.account_publish_entitlement(uuid) from reserve_sample_catalogue_reader",
            );
          try {
            assert.ok([404, 503].includes((await get()).status));
            assert.equal((await get()).status, 410);
          } finally {
            if (state === "unavailable")
              sql(
                "grant execute on function reserve_internal.account_publish_entitlement(uuid) to reserve_sample_catalogue_reader",
              );
            decision(f.target);
            if (state === "withdrawn") f.version = approve(f.target);
          }
        },
      );
    const samples = [];
    for (let i = 0; i < 35; i++) {
      const t = performance.now();
      const form = await reader.form(q());
      assert.equal(form.items.length, 5);
      if (i >= 5) samples.push(performance.now() - t);
    }
    samples.sort((a, b) => a - b);
    console.log(
      "Form context read, 30 warmed samples, median/p95 ms",
      samples[14].toFixed(1),
      samples[28].toFixed(1),
    );
    console.log("Proposal HTTP acceptance groups passed:", checks);
  } finally {
    await reader.close();
  }
}
