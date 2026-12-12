// Called only on the disposable Commercial clone. Actor claims come from fresh
// OAuth sessions established against the local provider before cloning.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { randomUUID, createHash } from "node:crypto";
import console from "node:console";
export function commercialGrants({
  db,
  source,
  book,
  organization,
  q,
  clone,
  customers,
}) {
  assert.equal(customers.length, 2);
  const proof = (v) => createHash("sha256").update(v).digest("hex");
  const grants = new Map();
  const reviewer = clone + "_review",
    consumer = clone + "_consume";
  db(`create role ${reviewer} nologin;create role ${consumer} nologin;
      grant veni_entitlement_reviewer to ${reviewer};grant veni_entitlement_consumer to ${consumer};
      insert into veni_entitlement.authority values(${q(book)},'${reviewer}','review'),(${q(book)},'${reviewer}','manage'),(${q(book)},'${consumer}','consume')`);
  db(source("tests/integration/entitlement-probes.sql"));
  db(
    "insert into veni_orders.product values('reserve') on conflict do nothing;insert into veni_orders.capability values('reserve','workspace') on conflict do nothing",
  );
  const policy =
    db(`insert into veni_entitlement.policy(book,product,capability,version,basis,validity,proof,rule)
    values(${q(book)},'reserve','workspace',1,'pilot',tstzrange(now()-interval '1 hour',now()+interval '1 day'),'${proof("synthetic")}',
    'synthetic_full_invoice_hold_on_any_adjustment_v1') returning id`);
  function decide(person, target) {
    const claims = JSON.parse(
      Buffer.from(person.access.split(".")[1], "base64url"),
    );
    assert.equal(claims.sub, person.id);
    const result = JSON.parse(
      db(`begin;set local role authenticated;set local request.jwt.claims='${JSON.stringify(claims).replaceAll("'", "''")}';
      select public.c25_demo_reserve(${q(target)});commit`),
    );
    assert.equal(result.target, target);
    assert.equal(result.capability, "workspace");
    assert.equal(result.product, "reserve");
    return result.status;
  }
  for (const customer of customers) {
    // Verified organization and environment binding are upstream private operations.
    const { org, payer, customer: party } = organization(customer);
    db(
      `insert into veni_account_entitlements.reserve_businesses(business_id,organization_id) values(${q(customer.target)},${q(org)})`,
    );
    const env =
      db(`insert into veni_billing.environment(account_id,customer_id,organisation_id,reserve_business,verification)
      values(${q(payer)},${q(party)},${q(org)},${q(customer.target)},gen_random_uuid()) returning id`);
    assert.equal(decide(customer, customer.target), "DENIED");
    const key =
      db(`set session authorization ${reviewer};select veni_entitlement.review(${q(book)},${q(policy)},${q(payer)},${q(env)},
      '${proof(randomUUID())}','synthetic pilot review')`);
    const grant = db(
      `set session authorization ${consumer};select veni_entitlement.apply_instruction(${q(book)},${q(key)})`,
    );
    grants.set(customer.target, grant);
  }
  return (afterUpgrade = false) => {
    for (const user of customers)
      for (const target of customers)
        assert.equal(
          decide(user, target.target),
          user === target ? "ALLOWED" : "DENIED",
        );
    if (afterUpgrade) {
      const [withdrawn, continuing] = customers;
      const revision = db(`set session authorization ${reviewer};
        select veni_entitlement.change_state(${q(book)},${q(grants.get(withdrawn.target))},0,
          'revoke',${q(randomUUID())},'Synthetic contract closure','${proof(randomUUID())}')`);
      assert.equal(revision, "1");
      assert.equal(decide(withdrawn, withdrawn.target), "DENIED");
      assert.equal(decide(continuing, continuing.target), "ALLOWED");
      console.log(
        "PASS committed Commercial revocation takes effect on the next decision for its business only",
      );
    }
    console.log(
      "PASS two independent Commercial pilot instructions, typed environment bindings and owner-scoped decisions",
    );
  };
}
