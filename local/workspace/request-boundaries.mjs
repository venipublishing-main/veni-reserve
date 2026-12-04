import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import {
  authorize,
  newUser,
  ok,
  rpc,
  sql,
  approveClient,
  withdrawClient,
} from "../practitioner-schedules/fixture.mjs";
import { decision, withdrawDecision } from "../published-catalogue/fixture.mjs";

export async function requestBoundaries({
  f,
  q,
  t,
  submit,
  args,
  detail,
  queue,
  call,
  offer,
  commit,
  fail,
  free,
  count,
  clock,
  setClock,
  originalClock,
  resetAttempts,
  policy,
  note,
}) {
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  resetAttempts();
  const ticket = await submit(await free()),
    id = ticket.key,
    accept = args(id),
    decline = args(id, "DECLINED");
  const person = await newUser(),
    token = await authorize(f.client, person.token),
    member = randomUUID(),
    custom = randomUUID();
  txn(`insert into reserve.users(id) values('${person.id}') on conflict do nothing;
 insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${t}','${person.id}','ACTIVE');
 insert into reserve.roles(id,tenant_id,kind,code,display_name) values('${custom}','${t}','CUSTOM','reviewer','Reviewer')`);
  const assign = (role) =>
    txn(
      `delete from reserve.membership_roles where membership_id='${member}';insert into reserve.membership_roles values('${member}','${role}')`,
    );
  const rights = [
    "tenant.read",
    "requests.list",
    "requests.read",
    "requests.accept",
    "requests.decline",
    "appointments.create",
    "customers.read_all",
    "services.read",
    "staff.read",
    "availability.read_all",
  ];
  const caps = (arr) =>
    txn(
      `delete from reserve.role_permissions where role_id='${custom}';insert into reserve.role_permissions values ` +
        arr.map((p) => `('${custom}','${p}')`).join(","),
    );
  for (const role of [1, 2, 3, 4]) {
    assign("10000000-0000-4000-8000-00000000000" + role);
    for (const res of [
      await queue("PENDING", token),
      await detail(id, token),
      await call(accept, "review", null, token),
      await call(decline, "review", null, token),
    ]) {
      if (role === 4) await fail(res, ["unauthorized"]);
      else await ok(res);
    }
  }
  assign(custom);
  for (const missing of rights) {
    caps(rights.filter((r) => r !== missing));
    for (const [needs, response] of [
      [["tenant.read", "requests.list"], await queue("PENDING", token)],
      [["tenant.read", "requests.read"], await detail(id, token)],
      [
        rights.filter(
          (r) => !["requests.list", "requests.decline"].includes(r),
        ),
        await call(accept, "review", null, token),
      ],
      [
        ["tenant.read", "requests.read", "requests.decline"],
        await call(decline, "review", null, token),
      ],
    ]) {
      if (needs.includes(missing)) await fail(response, ["unauthorized"]);
      else {
        const v = await ok(response);
        if (missing === "customers.read_all" && "verified_email" in v)
          assert.equal(v.verified_email, null);
      }
    }
  }
  caps(rights);
  await fail(await detail(randomUUID()), ["request_unavailable"]);
  await fail(
    await rpc(token, "request_detail", {
      target: randomUUID(),
      request_id: id,
    }),
    ["unauthorized"],
  );
  const reviewed = await offer(accept);
  await fail(await call(reviewed, "receipt", reviewed.review, token), [
    "review_mismatch",
  ]);
  withdrawClient(f.client);
  try {
    await fail(await commit(reviewed), ["unauthorized"]);
  } finally {
    approveClient(f.client);
  }
  assert.equal(
    sql(
      `delete from auth.sessions where user_id='${person.id}' and oauth_client_id='${f.client.client_id}' returning user_id`,
    ),
    person.id,
  );
  await fail(await detail(id, token), ["unauthorized"]);
  for (const role of ["anon", "authenticated", "service_role"]) {
    assert.equal(
      sql(`select has_table_privilege('${role}','reserve_internal.request_decisions','SELECT,INSERT,UPDATE,DELETE')
    or has_function_privilege('${role}','reserve_internal.request_stamp(jsonb)','EXECUTE')`),
      "f",
    );
  }
  console.log(
    "PASS four standard roles, ten independently removed permissions, redacted contact, cross-tenant and unknown identities, actor-bound proof, withdrawn client and revoked session",
  );
  const initial = count("appointments");
  withdrawDecision(t);
  try {
    await fail(await commit(reviewed), ["publication_unavailable"]);
  } finally {
    decision(t);
  }
  for (const [table, column, id, updated, originalValue, message] of [
    [
      "services",
      "price_minor_units",
      f.wheel,
      "45100",
      "45000",
      "terms_changed",
    ],
    [
      "staff_members",
      "public_display_name",
      f.mara,
      "'Different practitioner label'",
      "'Mara Ellis'",
      "assignment_changed",
    ],
  ]) {
    // The catalogue fixture withdraws publication on every edit. Reinstall the same
    // synthetic generation to exercise independent protection against adapter drift.
    const publish = () =>
      txn(`insert into reserve_sample.publication(tenant_id,slug,version,profile_revision)
      select tenant_id,'${q.slug}','${q.version}',revision from reserve_internal.tenant_business_settings where tenant_id='${t}'`);
    const update = (value) =>
      txn(
        `update reserve_internal.${table} set ${column}=${value} where tenant_id='${t}' and id='${id}'`,
      );
    update(updated);
    try {
      await fail(await commit(reviewed), ["publication_unavailable"]);
      publish();
      await fail(await commit(reviewed), [message]);
    } finally {
      update(originalValue);
      publish();
    }
  }
  txn(`insert into reserve_internal.booking_form_revisions values('${t}','${note}','question',2,null,null,'short_text','Changed wording',true,'{}');
 update reserve_internal.booking_form_items set published_revision=2 where tenant_id='${t}' and id='${note}'`);
  try {
    await fail(await commit(reviewed), ["requirements_changed"]);
  } finally {
    txn(
      `update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${t}' and id='${note}'`,
    );
  }
  try {
    setClock("clock_timestamp()+interval '25 hours'");
    await fail(await commit(reviewed), ["request_expired"]);
    assert.equal((await ok(await detail(id))).state, "EXPIRED");
  } finally {
    originalClock(clock);
  }
  assert.equal((await ok(await detail(id))).state, "PENDING");
  assert.equal(count("appointments"), initial);
  const writes = [
    "request_decisions",
    "public_booking_principals",
    "customers",
    "customer_profiles",
    "appointments",
    "appointment_history",
    "booking_participants",
    "booking_people_context",
    "booking_answers",
    "booking_consent_evidence",
    "appointment_outbox",
    "booking_request_events",
  ];
  const counts = () =>
    sql(
      `select jsonb_build_array(` +
        writes
          .map((name) => `(select count(*) from reserve_internal.${name})`)
          .join(",") +
        ")",
    );
  const before = counts();
  sql(
    "create function reserve_internal.reception_abort_fixture() returns trigger language plpgsql as $$begin raise exception using errcode='PT409',message='forced_rollback';end$$",
  );
  try {
    for (const name of writes) {
      sql(
        `create trigger reception_abort after insert on reserve_internal.${name} for each row execute function reserve_internal.reception_abort_fixture()`,
      );
      try {
        await fail(await commit(reviewed), ["forced_rollback"]);
        assert.equal(counts(), before);
        assert.deepEqual(
          await ok(await call(reviewed, "receipt", reviewed.review)),
          { recorded: false },
        );
      } finally {
        sql(`drop trigger reception_abort on reserve_internal.${name}`);
      }
    }
  } finally {
    sql("drop function reserve_internal.reception_abort_fixture()");
  }
  await policy("APPROVAL_REQUIRED", true);
  await fail(await commit(reviewed), ["admission_changed"]);
  await policy("APPROVAL_REQUIRED");
  await fail(await commit(reviewed), ["admission_changed"]);
  assert.equal((await ok(await detail(id))).state, "PENDING");
  await ok(await commit(await offer(decline)));
  console.log(
    "PASS retained pending state across publication, wording, expiry and admission changes, complete rollback at twelve write boundaries",
  );
}
