import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function prepareDecision(
  token,
  pair,
  decision_key = randomUUID(),
) {
  const { rpc } = await import("../practitioner-schedules/fixture.mjs");
  const response = await rpc(token, "prepare_staff_link", {
    ...pair,
    decision_key,
  });
  assert.equal(response.status, 200);
  const { creation_key } = await response.json();
  assert.ok(creation_key);
  assert.notEqual(creation_key, decision_key);
  return { ...pair, creation_key };
}

export async function prepareBrowserDecision(
  call,
  manager,
  resource,
  staff,
  member_user,
) {
  const decision_key = randomUUID();
  const response = await call(manager, resource, "POST", {
    staff,
    member_user,
    decision_key,
  });
  assert.equal(response.status, 200, await response.clone().text());
  const { creation_key } = await response.json();
  assert.ok(creation_key);
  assert.notEqual(creation_key, decision_key);
  return creation_key;
}
