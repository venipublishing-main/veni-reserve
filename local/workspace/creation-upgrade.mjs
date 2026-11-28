import { registrationUpgrade } from "./registration-upgrade.mjs";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import console from "node:console";
import { authority } from "./staff-link-upgrade-catalog.mjs";
import { rpc, ok, sql } from "../practitioner-schedules/fixture.mjs";

export async function creationUpgrade({ f, booking, install, snapshot, previewArgs }) {
  const { target, token } = f;
  const seed = JSON.parse(
    sql(
      `select jsonb_build_object('key',request_key,'fp',fingerprint) from reserve_internal.operator_booking_requests where appointment_id='${booking}'`,
    ),
  );
  const [, service, location, start_ms, selection, practitioner, customer] =
    seed.fp;
  const args = {
    target,
    service,
    location,
    start_ms,
    selection,
    practitioner,
    customer,
    request_key: seed.key,
  };
  const old = await ok(await rpc(token, "create_operator_appointment", args));
  const preview = await ok(await rpc(token, "named_move_day", previewArgs));
  const before = authority(),
    rows = snapshot();
  install("20261128073416_reserve_reviewed_operator_creation.sql");
  const after = authority();
  const own = "reserve_booking_executor",
    schema = "reserve_internal.";
  const api = [
    "creation_customers",
    "creation_choices",
    "creation_day",
    "creation_review",
    "commit_creation",
  ];
  const internal = [
    "require_creation_selection",
    "creation_subject",
    "creation_stamp",
    "named_grid_starts",
    "create_booking_decision",
  ];
  const expected = [
    ...api.map((n) => ["public.reserve_" + n, "postgres"]),
    ...api.map((n) => [schema + n, own]),
    ...internal.map((n) => [schema + n, "postgres"]),
  ];
  const changed = [
    "workspace_context",
    "named_preview_projection",
    "create_operator_appointment",
    "operator_can_book",
  ].map((n) => schema + n);
  const identity = (row) => row.split("|")[0].split("(")[0];
  for (const name of changed) {
    const a = before.functions.find((x) => identity(x) === name),
      b = after.functions.find((x) => identity(x) === name);
    assert.ok(a && b);
    assert.equal(
      a.slice(0, a.lastIndexOf("|")),
      b.slice(0, b.lastIndexOf("|")),
    );
    assert.notEqual(a, b);
  }
  for (const kind of Object.keys(before)) {
    const additions = after[kind].filter((x) => !before[kind].includes(x));
    const removed = before[kind].filter((x) => !after[kind].includes(x));
    if (kind === "functions") {
      assert.deepEqual(removed.map(identity).sort(), changed.slice().sort());
      assert.deepEqual(
        additions
          .filter((x) => !changed.includes(identity(x)))
          .map((x) => [identity(x), x.split("|")[1]])
          .sort(),
        expected.slice().sort(),
      );
    } else {
      assert.deepEqual(removed, []);
      if (kind === "execute") {
        const grants = expected.map(([n]) => [
          n,
          internal.some((i) => n === schema + i) ? own : "authenticated",
          "EXECUTE",
          "f",
        ]);
        grants.push([
          schema + "named_grid_starts",
          "reserve_lifecycle_executor",
          "EXECUTE",
          "f",
        ]);
        assert.deepEqual(
          additions.map((x) => [identity(x), ...x.split("|").slice(1)]).sort(),
          grants.sort(),
        );
      } else if (kind === "policies") {
        assert.deepEqual(
          additions.map((x) => x.split("|").slice(0, 5).join("|")).sort(),
          [
            ["creation_offer_key", "creation_key_read"],
            ["customer_profiles", "creation_profile_read"],
            ["booking_form_items", "creation_evidence_items"],
            ["booking_form_revisions", "creation_evidence_revisions"],
          ]
            .map(([t, n]) => schema + t + "|" + n + "|r|t|" + own)
            .sort(),
        );
      } else if (kind === "columns") {
        const permitted = {
          creation_offer_key: ["secret"],
          customer_profiles: [
            "tenant_id",
            "customer_id",
            "given_name",
            "surname",
            "email",
            "telephone",
          ],
          booking_form_items: [
            "tenant_id",
            "id",
            "published_revision",
            "archived",
          ],
          booking_form_revisions: [
            "tenant_id",
            "item_id",
            "revision",
            "required",
            "service_id",
            "location_id",
          ],
          services: ["status", "online_bookable"],
          staff_members: ["status", "online_bookable", "public_visible"],
          locations: ["status"],
          eligibility_links: ["location_id", "online_bookable_override"],
        };
        const targetGrants = Object.entries(permitted).flatMap(([t, cols]) =>
          cols.map((c) => schema + t + "." + c + "|" + own + "|SELECT|f"),
        );
        assert.deepEqual(
          additions.sort(),
          targetGrants.filter((x) => !before.columns.includes(x)).sort(),
        );
      } else if (kind === "schemas") {
        assert.deepEqual(
          additions,
          ["extensions|" + own + "|USAGE|f"].filter(
            (x) => !before.schemas.includes(x),
          ),
        );
      } else assert.deepEqual(additions, []);
    }
  }
  assert.deepEqual(
    await ok(await rpc(token, "create_operator_appointment", args)),
    old,
  );
  const missing = await rpc(token, "create_operator_appointment", {
    ...args,
    request_key: randomUUID(),
  });
  assert.equal((await missing.json()).message, "reviewed_creation_required");
  assert.deepEqual(
    await ok(await rpc(token, "named_move_day", previewArgs)),
    preview,
  );
  assert.equal(snapshot(), rows);
  console.log(
    "PASS populated v47 exact function owners, ACLs, policies, memberships, operational records and historical M4 creation receipt after reassignment",
  );
  await registrationUpgrade({f,install,snapshot,legacy:args,original:old,previewArgs});
}
