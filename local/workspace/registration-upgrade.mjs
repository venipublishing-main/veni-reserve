import {contactUpgrade} from "./contact-upgrade.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { authority } from "./staff-link-upgrade-catalog.mjs";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";

export async function registrationUpgrade({
  f,
  install,
  snapshot,
  legacy,
  original,
  previewArgs,
}) {
  const { target, token } = f;
  const send = (n, args) => rpc(token, n, { target, ...args }).then(ok);
  const customer = randomUUID();
  sql(
    `insert into reserve_internal.customers values('${customer}','${target}');insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${target}','${customer}','Casey','Upgrade')`,
  );
  const assign = {
    customer,
    service: legacy.service,
    location: legacy.location,
    practitioner: previewArgs.destination,
  };
  const day = await send("creation_day", {
    ...assign,
    on_date: previewArgs.on_date,
  });
  assert.ok(day.starts.length >= 2);
  const command = async (start_ms) => ({
    ...assign,
    start_ms,
    request_key: randomUUID(),
    review: (await send("creation_review", { ...assign, start_ms })).review,
  });
  const saved = await command(day.starts[0]),
    receipt = await send("commit_creation", { ...saved, receipt_only: false });
  const pending = await command(day.starts.at(-1));
  const profiles = () =>
    ["customers", "customer_profiles", "operator_booking_requests"].map(
      (table) =>
        sql(
          `select coalesce(jsonb_agg(to_jsonb(t) order by to_jsonb(t)::text),'[]') from reserve_internal.${table} t`,
        ),
    );
  const data = snapshot(),
    people = profiles(),
    before = authority();
  install("20261128104000_reserve_customer_registration.sql");
  const after = authority();
  assert.equal(snapshot(), data);
  assert.deepEqual(profiles(), people);
  const schema = "reserve_internal.",
    role = "reserve_customer_registrar";
  const api = [
      "review_registration",
      "register_customer",
      "registration_receipt",
    ],
    helpers = [
      "can_register_customer",
      "registration_profile",
      "registration_stamp",
    ];
  const routine = (row) => row.split("(")[0];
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
      const expected = [
        ...api.map((n) => ["public.reserve_" + n, "postgres"]),
        ...api.map((n) => [schema + n, role]),
        ...helpers.map((n) => [
          schema + n,
          n === "registration_stamp" ? "reserve_booking_executor" : "postgres",
        ]),
      ];
      assert.deepEqual(
        added
          .filter((x) => x !== changed)
          .map((x) => [routine(x), x.split("|")[1]])
          .sort(),
        expected.sort(),
      );
      continue;
    }
    assert.deepEqual(removed, []);
    if (kind === "execute") {
      const auth = api.flatMap((n) =>
        ["public.reserve_" + n, schema + n].map((name) => [
          name,
          "authenticated",
          "EXECUTE",
          "f",
        ]),
      );
      const priv = [
        ...helpers,
        "schedule_actor",
        "current_membership_id",
        "has_capability",
        "tenant_access_enabled",
        "new_unverified_customer",
      ].map((n) => [schema + n, role, "EXECUTE", "f"]);
      assert.deepEqual(
        added.map((x) => [routine(x), ...x.split("|").slice(1)]).sort(),
        [...auth, ...priv].sort(),
      );
    } else if (kind === "columns") {
      const columns = {};
      columns["reserve.tenants"] = { SELECT: "id status" };
      columns[schema + "customers"] = {
        INSERT: "tenant_id",
        SELECT: "id tenant_id",
      };
      columns[schema + "customer_profiles"] = {
        INSERT: "tenant_id customer_id given_name surname email telephone",
        SELECT: "tenant_id customer_id given_name surname email telephone",
      };
      columns[schema + "customer_registrations"] = {
        INSERT:
          "tenant_id actor_user_id actor_membership_id request_key customer_id fingerprint",
        SELECT:
          "tenant_id actor_user_id request_key customer_id registered_at fingerprint",
      };
      const expected = Object.entries(columns).flatMap(([t, ops]) =>
        Object.entries(ops).flatMap(([op, cs]) =>
          cs.split(" ").map((c) => [t + "." + c, role, op, "f"].join("|")),
        ),
      );
      assert.deepEqual(added.sort(), expected.sort());
    } else if (kind === "schemas")
      assert.deepEqual(
        added.sort(),
        ["reserve", "reserve_internal"]
          .map((n) => [n, role, "USAGE", "f"].join("|"))
          .sort(),
      );
    else if (kind === "policies") {
      const expected = [
        "reserve.tenants|registrar_active_business|r",
        schema + "customers|registrar_customer_insert|a",
        schema + "customers|registrar_customer_return|r",
        schema + "customer_profiles|registrar_profile_insert|a",
        schema + "customer_profiles|registrar_profile_review|r",
        schema + "customer_registrations|registration_receipt_read|r",
        schema + "customer_registrations|registration_receipt_insert|a",
      ];
      assert.deepEqual(
        added.map((x) => x.split("|").slice(0, 5).join("|")).sort(),
        expected.map((x) => x + "|t|" + role).sort(),
      );
    } else if (kind === "memberships") {
      // PostgreSQL gives the managed role creator ADMIN only, matching the booking executor.
      assert.deepEqual(added, [role + "|postgres|supabase_admin|t|f|f"]);
    } else assert.deepEqual(added, []);
  }
  assert.deepEqual(await send("create_operator_appointment", legacy), original);
  assert.deepEqual(
    await send("commit_creation", { ...saved, receipt_only: true }),
    receipt,
  );
  assert.ok(
    (await send("commit_creation", { ...pending, receipt_only: false }))
      .appointment_id,
  );
  console.log(
    "PASS populated v48 data, profiles, receipt, function owners/definitions, exact ACL and policy delta, memberships, historical v1 and reviewed v2 receipts and pre-upgrade signed offer",
  );
  await contactUpgrade({send,install,assign,date:previewArgs.on_date,legacy,original,saved,receipt});
}
