import { randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { URL, pathToFileURL } from "node:url";
import process from "node:process";
import {
  authorize,
  catalogueRecord,
  createBusiness,
  newUser,
  ok,
  registerClient,
  rpc,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";

export const slug = "alder-clay";
const stack = process.argv[2];
export const keyFile = join(stack, "catalogue-publishable-key");
export function install() {
  const container = "supabase_db_reserve_m32_local";
  assert.equal(
    execFileSync(
      "docker",
      [
        "inspect",
        container,
        "--format",
        '{{index .Config.Labels "com.supabase.cli.project"}}',
      ],
      { encoding: "utf8" },
    ).trim(),
    "reserve_m32_local",
  );
  assert.equal(
    sql(
      "select to_regnamespace('reserve_sample') is null and to_regprocedure('reserve_internal.account_publish_entitlement(uuid)') is not null",
    ),
    "t",
    "Fresh disposable database required",
  );
  sql(
    "set reserve.local_catalogue_fixture='reserve_m32_local';\n" +
      ["catalogue.sql", "availability.sql"]
        .map((name) => readFileSync(new URL(name, import.meta.url), "utf8"))
        .join("\n"),
  );
  const password = randomBytes(32).toString("hex");
  sql("alter role reserve_sample_day_transport password '" + password + "'");
  writeFileSync(join(stack, "day-reader-key"), password, { mode: 0o600 });
  const status = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "node_modules/supabase/dist/supabase.js",
        "status",
        "--workdir",
        stack,
        "-o",
        "json",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ),
  );
  assert.equal(status.API_URL, "http://127.0.0.1:59421");
  writeFileSync(keyFile, status.PUBLISHABLE_KEY);
}

// Exercise the installed Account adapter with synthetic decisions. Revocation
// and reapproval retain separate decision rows and use the existing booking fence.
export function withdrawDecision(target) {
  uuid(target);
  sql(`begin;
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id='${target}';
    update veni_account_entitlements.reserve_publish_grants set revoked_at=now()
      where business_id='${target}' and revoked_at is null;
    commit`);
}

export function decision(target, fields = {}) {
  uuid(target);
  const {basis='free_pilot', valid_from='2020-01-01Z', expires_at='2099-01-01Z', revoked_at=null} = fields;
  assert.ok(Object.keys(fields).every(k => ['basis','valid_from','expires_at','revoked_at'].includes(k)));
  const literal = value => value === null ? 'null' : "'" + value.replaceAll("'", "''") + "'";
  sql(`begin;
    update reserve_internal.operator_booking_gates set generation=generation+1 where tenant_id='${target}';
    insert into veni_account_entitlements.organizations values ('${target}') on conflict do nothing;
    insert into veni_account_entitlements.reserve_businesses values ('${target}','${target}') on conflict do nothing;
    update veni_account_entitlements.reserve_publish_grants set revoked_at=now() where business_id='${target}' and revoked_at is null;
    insert into veni_account_entitlements.reserve_publish_grants values
      (gen_random_uuid(),'${target}','${target}',${literal(basis)},${literal(valid_from)},${literal(expires_at)},${literal(revoked_at)});
    commit`);
}
export function approve(target, publishedSlug = slug) {
  assert([slug, "parity-studio","creation-studio"].includes(publishedSlug) || /^(?:contact|assisted|admission)-[0-9a-f]{8}$/.test(publishedSlug));
  return uuid(
    sql(`begin; lock table reserve.tenants,reserve_internal.tenant_business_settings,reserve_internal.services,
    reserve_internal.locations,reserve_internal.staff_members,reserve_internal.eligibility_links in share mode;
    insert into reserve_sample.publication(tenant_id,slug,version,profile_revision)
    select tenant_id,'${publishedSlug}',gen_random_uuid(),revision from reserve_internal.tenant_business_settings where tenant_id='${uuid(target)}'
    on conflict(tenant_id) do update set version=excluded.version,profile_revision=excluded.profile_revision returning version;commit`),
  );
}

export async function seed(published = true) {
  const user = await newUser(),
    client = await registerClient(),
    token = await authorize(client, user.token);
  sql(`insert into reserve_internal.oauth_clients values ('${uuid(client.client_id)}')`);
  const { target } = await createBusiness(token, "Africa/Johannesburg");
  await ok(
    await rpc(token, "save_tenant_business_settings", {
      target,
      expected_revision: 1,
      display_name: "Alder Clay Studio",
      timezone: "Africa/Johannesburg",
      default_locale: "en-ZA",
      default_currency: "ZAR",
      staff_member_singular: "Tutor",
      staff_member_plural: "Tutors",
    }),
  );
  const rec = async (kind, key, attrs) => {
    const item = catalogueRecord(token, target, kind, key, attrs);
    await item.save();
    return item.id;
  };
  const base = { status: "ACTIVE", public_visible: true, sort_order: 0 };
  const service = (name, order, price, display, description) =>
    rec("service", "service", {
      ...base,
      sort_order: order,
      name,
      description,
      category: "Clay workshops",
      duration_minutes: 60,
      price_minor_units: price,
      currency_override: null,
      price_display: display,
      buffer_before_minutes: 0,
      buffer_after_minutes: 0,
      min_notice_minutes: null,
      max_advance_days: null,
      online_bookable: true,
    });
  const wheel = await service(
    "Wheel introduction",
    1,
    45000,
    "AMOUNT",
    "Learn to centre clay and throw your first small form on the wheel.",
  );
  const hand = await service(
    "Handbuilding session",
    2,
    32000,
    "FROM",
    "Explore coils, slabs and pinch pots with a tutor.",
  );
  const consult = await service(
    "Studio consultation",
    3,
    87654,
    "HIDDEN",
    "Discuss a project and the materials it needs.",
  );
  const loc = (name, kind, sort_order) =>
    rec("location", "location", {
      ...base,
      name,
      kind,
      sort_order,
      description: null,
      timezone_override: null,
    });
  const river = await loc("River studio", "PHYSICAL", 1),
    remote = await loc("Online studio", "VIRTUAL", 2);
  const person = (name, public_display_name, public_visible, sort_order) =>
    rec("staff", "staff", {
      ...base,
      name,
      public_display_name,
      public_visible,
      sort_order,
      biography: public_visible
        ? "Wheel throwing and handbuilding tutor."
        : "Private biography marker",
      online_bookable: true,
      no_preference_eligible: true,
    });
  const mara = await person("Private staff name marker", "Mara Ellis", true, 1),
    hidden = await person(
      "Hidden staff marker",
      "Private tutor marker",
      false,
      2,
    );
  const link = (kind, staff_id, service_id, location_id, patch = {}) =>
    rec("eligibility", "link", {
      kind,
      staff_id,
      service_id,
      location_id,
      enabled: true,
      online_bookable_override: null,
      duration_override_minutes: null,
      buffer_before_override_minutes: null,
      buffer_after_override_minutes: null,
      price_override_minor_units: null,
      ...patch,
    });
  await link("SERVICE_LOCATION", null, wheel, river);
  await link("SERVICE_LOCATION", null, hand, river);
  await link("SERVICE_LOCATION", null, hand, remote);
  for (const staff of [mara, hidden]) {
    await link("STAFF_SERVICE", staff, wheel, null);
    await link(
      "STAFF_SERVICE",
      staff,
      hand,
      null,
      staff === hidden
        ? { duration_override_minutes: 90, price_override_minor_units: 29000 }
        : {},
    );
    await link("STAFF_LOCATION", staff, null, river);
    if (staff === mara) await link("STAFF_LOCATION", staff, null, remote);
  }
  sql(
    `begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='${target}';commit`,
  );
  if (published) {
    decision(target);
    approve(target);
  }
  return {
    target,
    wheel,
    hand,
    consult,
    river,
    remote,
    mara,
    hidden,
    token,
    client,
  };
}
export async function configureHours(f, publishedSlug = slug) {
  const write = (op, args) =>
    rpc(f.token, op, { target: f.target, ...args }).then(ok);
  await write("save_booking_defaults", { expected: 2, notice: 0, horizon: 90 });
  for (const staff of [f.mara, f.hidden]) {
    const periods =
      staff === f.mara
        ? [
            { opens: 540, closes: 720 },
            { opens: 782, closes: 990 },
          ]
        : [{ opens: 600, closes: 780 }];
    await write("save_practitioner_schedule", {
      practitioner: staff,
      expected: 0,
      week: Array.from({ length: 7 }, (_, day) => (day === 0 ? [] : periods)),
    });
  }
  const customer = randomUUID();
  sql(`begin;
    insert into reserve_internal.operator_booking_gates(tenant_id) values('${f.target}');
    insert into reserve_internal.operator_booking_locations values('${f.target}','${f.river}',false,false),('${f.target}','${f.remote}',false,false);
    insert into reserve_internal.operator_booking_services values('${f.target}','${f.river}','${f.wheel}',false),('${f.target}','${f.river}','${f.hand}',false),('${f.target}','${f.remote}','${f.hand}',false);
    insert into reserve_internal.operator_booking_policies values('${f.target}','${f.mara}',20,false),('${f.target}','${f.hidden}',30,false);
    insert into reserve_internal.customers values('${customer}','${f.target}');commit`);
  const version = approve(f.target, publishedSlug);
  return { ...f, customer, version, write };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  install();
  const { installFormReader, seedForm } = await import("./form-fixture.mjs");
  installFormReader();
  seedForm(await configureHours(await seed()));
  (await import("./commit-fixture.mjs")).installCommit();
}
