import { prepareDecision } from "./staff-decision-fixture.mjs";
import assert from "node:assert/strict";
import console from "node:console";
import { randomUUID } from "node:crypto";
import {
  newUser,
  registerClient,
  authorize,
  approveClient,
  withdrawClient,
  createBusiness,
  rpc,
  sql,
} from "../practitioner-schedules/fixture.mjs";
import { verifyLinkContention } from "./staff-link-contention.mjs";
import { seedAgenda } from "./agenda-fixture.mjs";

const client = await registerClient(),
  manager = await newUser(),
  worker = await newUser();
const token = await authorize(client, manager.token),
  own = await authorize(client, worker.token);
approveClient(client);
try {
  const { target } = await createBusiness(token);
  const foreign = await createBusiness(own);
  const member = randomUUID(),
    decisionKey = randomUUID();
  const { staff, otherStaff } = seedAgenda(
    sql,
    target,
    manager.id,
    Date.now(),
    1,
  );
  const txn = (s) => sql("begin isolation level serializable;" + s + ";commit");
  txn(`insert into reserve.memberships(id,tenant_id,user_id,status) values('${member}','${target}','${worker.id}','ACTIVE');
    insert into reserve.membership_roles values('${member}','10000000-0000-4000-8000-000000000004')`);
  const args = { target, staff, member_user: worker.id };
  async function call(name, patch = {}, t = token) {
    const res = await rpc(t, name, { ...args, ...patch });
    assert.equal(res.status, 200, await res.clone().text());
    return res.json();
  }
  const get = (creation_key) => call("read_staff_link", { creation_key });
  const create = (creation_key) =>
    call("establish_staff_link", { creation_key });
  const revoke = (expected_link) =>
    call("set_staff_user_link", { expected_link, revoke_link: true });
  const day = async () => (await rpc(own, "today_agenda", { target })).json();
  const membership = (status) =>
    txn(
      `update reserve.memberships set status='${status}' where id='${member}'`,
    );
  const person = (status) =>
    txn(
      `update reserve_internal.staff_members set status='${status}' where id='${staff}'`,
    );
  assert.deepEqual(await get(decisionKey), { link: null });
  assert.deepEqual(await call("read_staff_link", {}, own), {
    error: "access_denied",
  });
  assert.deepEqual(await call("read_staff_link", { target: foreign.target }), {
    error: "access_denied",
  });
  assert.equal((await create(decisionKey)).error, "link_conflict");
  const { creation_key: key } = await prepareDecision(token, args, decisionKey);
  assert.deepEqual(
    await call("prepare_staff_link", { decision_key: decisionKey }),
    { creation_key: key },
  );
  assert.equal((await create(decisionKey)).error, "link_conflict");
  await create(key); // Discard the response as a disconnected manager would.
  const receipt = await get(key);
  assert.ok(receipt.link);
  assert.deepEqual(await Promise.all([create(key), create(key)]), [
    receipt,
    receipt,
  ]);
  assert.equal((await create(randomUUID())).error, "link_conflict");
  assert.deepEqual(await get(randomUUID()), { link: null });
  person("INACTIVE");
  assert.equal((await day()).error, "staff_link_required");
  person("ACTIVE");
  membership("SUSPENDED");
  assert.equal((await day()).error, "access_denied");
  membership("ACTIVE");
  assert.ok((await day()).items.length);
  assert.deepEqual(await get(key), receipt);
  membership("REVOKED");
  membership("ACTIVE");
  assert.deepEqual(await get(key), { link: null });
  assert.equal((await day()).error, "staff_link_required");
  assert.equal((await create(key)).error, "link_conflict");
  const keys = [];
  for (let i = 0; i < 2; i++)
    keys.push((await prepareDecision(token, args)).creation_key);
  const attempts = await Promise.all(keys.map(create));
  const next = attempts.find((a) => a.link);
  assert.ok(next?.link && next.link !== receipt.link);
  assert.equal(attempts.filter((a) => a.error === "link_conflict").length, 1);
  assert.equal((await revoke(receipt.link)).error, "link_conflict");
  person("ARCHIVED");
  person("ACTIVE");
  assert.equal((await day()).error, "staff_link_required");
  const reassignment = await prepareDecision(token, {
    ...args,
    staff: otherStaff,
  });
  const replacement = await call("establish_staff_link", reassignment);
  assert.ok(replacement.link);
  const end = () =>
    call("set_staff_user_link", {
      staff: otherStaff,
      expected_link: replacement.link,
      revoke_link: true,
    });
  assert.deepEqual(await end(), { link: replacement.link, revoked: true });
  assert.deepEqual(await end(), { error: "link_conflict" });
  assert.equal(
    sql(`select count(*) from reserve_internal.staff_user_links where tenant_id='${target}' and established_by='${manager.id}' and revoked_at is not null and
    ((id='${receipt.link}' and withdrawal_source='membership_revoked' and revoked_by is null) or
     (id='${next.link}' and withdrawal_source='staff_archived' and revoked_by is null) or
     (id='${replacement.link}' and withdrawal_source is null and revoked_by=established_by))`),
    "3",
  );
  console.log(
    "PASS exact assignment recovery, concurrent receipts, denial, temporary pauses, terminal withdrawals, reassignment and retained evidence",
  );
  await verifyLinkContention({ token, own, args, member });
} finally {
  withdrawClient(client);
}
