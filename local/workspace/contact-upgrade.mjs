import { spawn } from "node:child_process";
import { once } from "node:events";
import process from "node:process";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import { authority } from "./staff-link-upgrade-catalog.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";
import { sql } from "../practitioner-schedules/fixture.mjs";

export async function contactUpgrade({
  send,
  install,
  assign,
  date,
  legacy,
  original,
  saved,
  receipt,
}) {
  const key = randomUUID(),
    p = {
      given_name: "Fern",
      surname: "Upgrade",
      email: "before@example.invalid",
      telephone: null,
    };
  const reg = await send("review_registration", {
    request_key: key,
    profile: p,
    after_id: null,
  });
  const registered = await send("register_customer", {
      request_key: key,
      profile: p,
      review: reg.review,
    }),
    customer = registered.customer_id;
  const a = { ...assign, customer },
    day = await send("creation_day", { ...a, on_date: date });
  const args = { ...a, start_ms: day.starts[0] },
    offer = await send("creation_review", args);
  const tables = relations().filter(
    (t) => t !== "reserve_internal.customer_profiles",
  );
  const profiles = () =>
    sql(
      "select jsonb_agg(to_jsonb(p)-'revision' order by tenant_id,customer_id) from reserve_internal.customer_profiles p",
    );
  const before = authority(),
    priorData = snapshot(tables),
    people = profiles();
  install("20261128113500_reserve_customer_contact_management.sql");
  assert.equal(snapshot(tables), priorData);
  assert.equal(profiles(), people);
  assert.equal(
    sql(
      "select count(*) from reserve_internal.customer_profiles where revision<>1",
    ),
    "0",
  );
  assert.equal(
    sql("select count(*) from reserve_internal.customer_contact_changes"),
    "0",
  );
  const after = authority(),
    schema = "reserve_internal.",
    role = "reserve_contact_editor";
  const api = [
      "search_customer_profiles",
      "customer_profile",
      "review_contacts",
      "contact_receipt",
      "correct_contacts",
    ],
    helpers = ["contact_values", "contact_stamp", "contact_access"];
  const routine = (x) => x.split("(")[0];
  for (const kind of Object.keys(before)) {
    const removed = before[kind].filter((x) => !after[kind].includes(x)),
      added = after[kind].filter((x) => !before[kind].includes(x));
    if (kind === "functions") {
      assert.deepEqual(removed.map(routine), [schema + "workspace_context"]);
      const changed = added.find(
        (x) => routine(x) === schema + "workspace_context",
      );
      assert.equal(
        changed.slice(0, changed.lastIndexOf("|")),
        removed[0].slice(0, removed[0].lastIndexOf("|")),
      );
      assert.deepEqual(
        added
          .filter((x) => x !== changed)
          .map((x) => [routine(x), x.split("|")[1]])
          .sort(),
        [
          ...api.map((n) => ["public.reserve_" + n, "postgres"]),
          ...api.map((n) => [schema + n, role]),
          ...helpers.map((n) => [
            schema + n,
            n === "contact_stamp" ? "reserve_booking_executor" : "postgres",
          ]),
        ].sort(),
      );
      continue;
    }
    assert.deepEqual(removed, []);
    if (kind === "execute") {
      const pub = api.flatMap((n) =>
        ["public.reserve_" + n, schema + n].map((fn) => [
          fn,
          "authenticated",
          "EXECUTE",
          "f",
        ]),
      );
      const internal = [
        ...helpers,
        "schedule_actor",
        "current_membership_id",
        "has_capability",
        "tenant_access_enabled",
        "registration_profile",
      ].map((n) => [schema + n, role, "EXECUTE", "f"]);
      assert.deepEqual(
        added.map((x) => [routine(x), ...x.split("|").slice(1)]).sort(),
        [...pub, ...internal].sort(),
      );
    } else if (kind === "columns") {
      const columns = {
        "reserve.tenants": { SELECT: "id status" },
        [schema + "customer_profiles"]: {
          SELECT:
            "tenant_id customer_id given_name surname email telephone revision",
          UPDATE: "email telephone revision",
        },
        [schema + "customer_contact_changes"]: {
          SELECT:
            "tenant_id customer_id actor_user_id request_key revision changed_at email_changed telephone_changed fingerprint",
          INSERT:
            "tenant_id customer_id actor_user_id actor_membership_id request_key revision email_changed telephone_changed fingerprint",
        },
      };
      assert.deepEqual(
        added.sort(),
        Object.entries(columns)
          .flatMap(([t, ops]) =>
            Object.entries(ops).flatMap(([op, cols]) =>
              cols
                .split(" ")
                .map((c) => [t + "." + c, role, op, "f"].join("|")),
            ),
          )
          .sort(),
      );
    } else if (kind === "schemas")
      assert.deepEqual(
        added.sort(),
        ["reserve", "reserve_internal"]
          .map((s) => s + "|" + role + "|USAGE|f")
          .sort(),
      );
    else if (kind === "policies") {
      const expected = [
        "reserve.tenants|contact_business|r",
        schema + "customer_profiles|contact_profile_read|r",
        schema + "customer_profiles|contact_profile_update|w",
        schema + "customer_contact_changes|contact_event_read|r",
        schema + "customer_contact_changes|contact_event_insert|a",
      ];
      assert.deepEqual(
        added.map((x) => x.split("|").slice(0, 5).join("|")).sort(),
        expected.map((x) => x + "|t|" + role).sort(),
      );
    } else if (kind === "memberships")
      assert.deepEqual(added, [role + "|postgres|supabase_admin|t|f|f"]);
    else assert.deepEqual(added, []);
  }
  const correction = {
    customer,
    expected: 1,
    request_key: randomUUID(),
    contacts: { email: "after@example.invalid", telephone: null },
  };
  const review = await send("review_contacts", correction);
  const correctionReceipt = await send("correct_contacts", {
    ...correction,
    review: review.review,
  });
  assert.deepEqual(
    await send("registration_receipt", {
      request_key: key,
      review: reg.review,
    }),
    registered,
  );
  assert.deepEqual(await send("create_operator_appointment", legacy), original);
  assert.deepEqual(
    await send("commit_creation", { ...saved, receipt_only: true }),
    receipt,
  );
  assert.ok(
    (
      await send("commit_creation", {
        ...args,
        request_key: randomUUID(),
        review: offer.review,
        receipt_only: false,
      })
    ).appointment_id,
  );
  console.log(
    "PASS populated v49 data, unchanged historical evidence, revision-one profiles, exact function/owner/ACL/policy/membership delta, historical registration and booking receipts and outstanding signed offer",
  );
  // Exercise the accepted v49 suites before adoption, retaining this real actor's historical receipts.
  for (const suite of [
    "contact-acceptance",
    "registration-acceptance",
    "contact-public-evidence",
    "assisted-upgrade",
    "capture-upgrade",
  ]) {
    const child = spawn(
      process.execPath,
      ["local/workspace/" + suite + ".mjs", process.argv[2]],
      { stdio: "inherit" },
    );
    const [code] = await once(child, "close");
    assert.equal(code, 0, suite + " failed");
  }
  assert.deepEqual(await send("create_operator_appointment", legacy), original);
  assert.deepEqual(
    await send("commit_creation", { ...saved, receipt_only: true }),
    receipt,
  );
  assert.deepEqual(
    await send("registration_receipt", {
      request_key: key,
      review: reg.review,
    }),
    registered,
  );
  const corrected = await send("contact_receipt", {
    customer,
    expected: 1,
    request_key: correction.request_key,
    review: review.review,
  });
  assert.deepEqual(corrected, correctionReceipt);
  console.log(
    "PASS authenticated recovery of populated v1/v2 creation, registration and correction receipts after v50 and v51",
  );
}
