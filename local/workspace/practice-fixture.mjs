// Shared synthetic setup for the HTTP/SQL regression and the human preview.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  approveClient,
  authorize,
  newUser,
  ok,
  registerClient,
  rpc,
  sql,
  uuid,
} from "../practitioner-schedules/fixture.mjs";
export async function configurePractice(roster = 2, options = {}) {
  assert.ok([2, 5].includes(roster));
  const client = options.client ?? await registerClient();
  if(!options.client) approveClient(client);
  async function user() {
    const account = await newUser();
    return { ...account, access: await authorize(client, account.token) };
  }
  const [owner, first, second, assigned, foreign] = await Promise.all(
    Array.from({ length: 5 }, (_, index) => index === 0 && options.owner ? options.owner : user()),
  );
  const call = (u, name, args) => rpc(u.access, name, args).then(ok);
  async function bootstrap(u) {
    if(options.onNewAccount) await options.onNewAccount(u);
    const { tenant_id } = u === owner && options.createOwnerDraft ? await options.createOwnerDraft() : await call(u, "bootstrap_setup_tenant", {
      request_key: randomUUID(),
    });
    if(options.onDraft) await options.onDraft(u,tenant_id);
    if(options.activateOwner) {
      if (u === owner) await options.activateOwner(u,tenant_id);
      return tenant_id;
    }
    // Platform bootstrap only: approval of this synthetic business for private operation.
    // The manager configures every catalogue, staff, schedule and dependency record.
    sql(
      "begin isolation level serializable;update reserve.tenants set status='ACTIVE' where id='" +
        uuid(tenant_id) +
        "';commit",
    );
    return tenant_id;
  }
  const target = await bootstrap(owner),
    other = await bootstrap(foreign);
  const manage = (n, args) => call(owner, n, { target, ...args });
  const settings = {
    display_name: options.name ?? "Daylight Optometry",
    timezone: options.timezone ?? "Africa/Johannesburg",
    default_locale: "en-ZA",
    default_currency: "ZAR",
    staff_member_singular: "Practitioner",
    staff_member_plural: "Practitioners",
  };
  if (options.inspectUtc) {
    if (options.saveUtc) await options.saveUtc(target, settings.display_name);
    else await manage("save_tenant_business_settings", { ...settings, timezone: "UTC", expected_revision: 0 });
    await options.inspectUtc(owner, target);
  }
  await manage("save_tenant_business_settings", { ...settings, expected_revision: options.inspectUtc ? 1 : 0 });
  const team = (action, extra = {}) => ({
    target,
    action,
    member: null,
    email: null,
    role_code: null,
    code: null,
    request_key: null,
    ...extra,
  });
  for (const [account, role] of [
    [first, "reception"],
    [second, "reception"],
    [assigned, "staff"],
  ]) {
    const code = randomBytes(32).toString("hex");
    const args = team("invite", {
      email: account.credentials.email,
      role_code: role,
      code,
      request_key: randomUUID(),
    });
    const invitation = await manage("practice_team", args);
    assert.deepEqual(await manage("practice_team", args), invitation);
    assert.equal(
      (await rpc(foreign.access, "practice_team", team("accept", { code }))).ok,
      false,
    );
    assert.equal(
      (await call(account, "practice_team", team("accept", { code })))
        .tenant_id,
      target,
    );
    assert.equal(
      (await call(account, "practice_team", team("accept", { code })))
        .tenant_id,
      target,
    );
  }
  const admission = {
    target,
    expected: 0,
    request_key: randomUUID(),
    proposal: { mode: "STAFF_ONLY", suspended: true },
  };
  const offer = await manage("admission_decision", {
    ...admission,
    action: "review",
    review: null,
  });
  await manage("admission_decision", {
    ...admission,
    action: "commit",
    review: offer.review,
  });
  assert.equal(
    (await manage("admission_configuration", { after_service: null })).business
      .suspended,
    true,
  );
  const directory = await manage("practice_team", team("list"));
  assert.equal(directory.members.length, 4);
  assert.equal(
    (await rpc(first.access, "practice_team", team("list"))).ok,
    false,
  );
  const common = { status: "ACTIVE", public_visible: false, sort_order: 0 };
  const { location_id: location } = await manage("save_tenant_location", {
    location: null,
    expected: 0,
    attributes: {
      ...common,
      name: "Main practice",
      kind: "PHYSICAL",
      description: null,
      timezone_override: null,
    },
  });
  const services = [],
    staff = [];
  const link = (kind, staff_id, service_id, location_id) =>
    manage("save_tenant_eligibility", {
      link: null,
      expected: 0,
      attributes: {
        kind,
        staff_id,
        service_id,
        location_id,
        enabled: true,
        online_bookable_override: kind === "STAFF_SERVICE" ? false : null,
        duration_override_minutes: null,
        buffer_before_override_minutes: null,
        buffer_after_override_minutes: null,
        price_override_minor_units: null,
      },
    });
  for (const [i, name] of (options.services ?? ["Eye examination", "Frame fitting"]).entries()) {
    const { service_id } = await manage("save_tenant_service", {
      service: null,
      expected: 0,
      attributes: {
        ...common,
        name,
        description: null,
        category: null,
        duration_minutes: i ? (options.longService ? 120 : 15) : 30,
        price_minor_units: 25000,
        currency_override: null,
        price_display: "AMOUNT",
        buffer_before_minutes: i ? 5 : 0,
        buffer_after_minutes: i ? 5 : 0,
        min_notice_minutes: null,
        max_advance_days: null,
        online_bookable: false,
      },
    });
    services.push(service_id);
    await link("SERVICE_LOCATION", null, service_id, location);
  }
  for (const name of options.practitioners ?? ["Dr Linden", "Dr Reed", "Dr Rose", "Dr West", "Dr Grey"].slice(0, roster)) {
    const { staff_id } = await manage("save_tenant_staff", {
      staff: null,
      expected: 0,
      attributes: {
        ...common,
        name,
        public_display_name: null,
        biography: null,
        online_bookable: false,
        no_preference_eligible: false,
      },
    });
    staff.push(staff_id);
    await link("STAFF_LOCATION", staff_id, null, location);
    for (const s of staff.length === 1 ? services : [services[0]])
      await link("STAFF_SERVICE", staff_id, s, null);
  }
  const week = Array.from({ length: 7 }, () => [
    { opens: 480, closes: 720 },
    { opens: 780, closes: 1020 },
  ]);
  for (const practitioner of staff)
    await manage("save_practitioner_schedule", {
      practitioner,
      expected: 0,
      week,
    });
  const defaults = await manage("read_booking_defaults", {});
  await manage("save_booking_defaults", {
    expected: defaults.revision,
    notice: 0,
    horizon: 45,
  });
  const grace = await manage("read_no_show_grace", {});
  await manage("save_no_show_grace", { expected: grace.revision, minutes: 5 });
  const [practitioner] = staff,
    [service] = services;
  const sources = {
    target,
    practitioner,
    site: location,
    service,
    expected: null,
    operation_id: null,
    requirements: null,
  };
  const requirements = {
    grid: 15,
    external: false,
    hours: false,
    capacity: false,
    resources: false,
    attendance: true,
  };
  for (const p of staff)
    for (const s of p === staff[0] ? services : [service]) {
      const subject = { ...sources, practitioner: p, service: s };
      const state = await manage("practice_sources", subject);
      const cmd = {
        ...subject,
        expected: state.revision,
        operation_id: randomUUID(),
        requirements,
      };
      const receipt = await manage("practice_sources", cmd);
      assert.deepEqual(await manage("practice_sources", cmd), receipt);
      assert.equal(
        (
          await rpc(owner.access, "practice_sources", {
            ...cmd,
            operation_id: randomUUID(),
          })
        ).status,
        409,
      );
    }
  for (const [u, t] of [
    [first, target],
    [assigned, target],
    [foreign, target],
    [owner, other],
  ])
    assert.equal(
      (await rpc(u.access, "practice_sources", { ...sources, target: t })).ok,
      false,
    );
  // Same expected revision, two distinct operation keys. Exactly one history row wins.
  const beforeRace = await manage("practice_sources", sources);
  const edits = [randomUUID(), randomUUID()].map((operation_id) => ({
    ...sources,
    expected: beforeRace.revision,
    operation_id,
    requirements,
  }));
  const race = await Promise.all(
    edits.map((input) => rpc(owner.access, "practice_sources", input)),
  );
  assert.deepEqual(race.map((r) => r.status).sort(), [200, 409]);
  assert.equal(
    (await manage("practice_sources", sources)).revision,
    beforeRace.revision + 1,
  );
  assert.equal(
    sql(
      "select count(*) from reserve_internal.practice_configuration_changes where tenant_id='" +
        target +
        "' and revision=" +
        (beforeRace.revision + 1),
    ),
    "1",
  );
  const pair = { target, staff: practitioner, member_user: assigned.id };
  const { creation_key } = await manage("prepare_staff_link", {
    ...pair,
    decision_key: randomUUID(),
  });
  await manage("establish_staff_link", { ...pair, creation_key });
  const date = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  if(options.openReception) await options.openReception({owner,target,first,second,directory});
  const projection = await manage("read_service_day", {
    service,
    practitioner,
    location,
    on_date: date,
    mode: "NAMED",
  });
  assert.equal(projection.eligible, false);
  const choices = await call(first, "creation_choices", {
    target,
    service: null,
    location: null,
    after_id: null,
  });
  assert.ok(choices.some((x) => x.id === service));
  const customers = [];
  for (const [given, email] of [
    ["Alex", "family@example.invalid"],
    ["Sam", "family@example.invalid"],
    ["Max", "max@example.invalid"],
  ]) {
    const profile = {
        given_name: given,
        surname: "Lake",
        email,
        telephone: null,
      },
      request_key = randomUUID();
    if(options.registerCustomer){
      customers.push(await options.registerCustomer(profile,request_key));
      continue;
    }
    const r = await call(first, "review_registration", {
      target,
      request_key,
      profile,
      after_id: null,
    });
    const args = { target, request_key, profile, review: r.review };
    const receipt = await call(first, "register_customer", args);
    assert.deepEqual(await call(first, "register_customer", args), receipt);
    customers.push(receipt.customer_id);
  }
  assert.equal(new Set(customers).size, 3);
  const ids = {
    target,
    service,
    location,
    practitioner,
    customer: customers[0],
  };
  const day = await call(first, "creation_day", { ...ids, on_date: date });
  assert.ok(day.starts.length >= 10);
  for (const account of [assigned, foreign]) {
    const denied = await rpc(account.access, "creation_review", {
      ...ids,
      start_ms: day.starts[0],
    });
    assert.equal(
      denied.status,
      403,
      "Operator creation requires current tenant authority",
    );
  }
  return {
    client,
    owner,
    first,
    second,
    assigned,
    foreign,
    other,
    target,
    call,
    user,
    manage,
    team,
    directory,
    location,
    services,
    staff,
    practitioner,
    service,
    sources,
    requirements,
    customers,
    date,
    ids,
    day,
  };
}
