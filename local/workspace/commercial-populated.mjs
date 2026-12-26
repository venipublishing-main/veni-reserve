// Rehearse two pinned upstream SQL regressions on a private database clone.
// All GoTrue identities and existing data belong to the disposable Reserve suite.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import process from "node:process";
import console from "node:console";
import { Buffer } from "node:buffer";
import {
  newUser,
  request,
  ok,
  uuid,
  sql,
  localProvider,
} from "../practitioner-schedules/fixture.mjs";

const pin = "13e5a90790a6997bb33ba5e95ac99b63d2582876";
const manifest = JSON.parse(
  readFileSync("docs/engineering/m6-24/adoption-manifest.json", "utf8"),
);
assert.equal(manifest.sources.commercial.commit, pin);
const preflight = process.argv.includes("--preflight");
const activation = process.argv.includes("--activation-upgrade");
const ordering = process.argv.includes("--agenda-order");
const colours = ordering || process.argv.includes("--practitioner-colours");
if (colours) assert.ok(activation && process.argv.includes("--release-candidate"));
const alternate = colours && localProvider.origin === "http://127.0.0.1:62921";
const integrated = preflight || activation;
assert.equal(
  localProvider.origin,
  alternate ? "http://127.0.0.1:62921" : integrated ? "http://127.0.0.1:59421" : "http://127.0.0.1:57121",
);
assert.ok(
  (activation ? ["60"] : ["58", "59"]).includes(
    sql("select count(*) from supabase_migrations.schema_migrations"),
  ),
);
const repo = process.argv[3];
assert.ok(repo);
const container = alternate ? "supabase_db_reserve_m629_local" : integrated
  ? "supabase_db_reserve_m32_local"
  : "supabase_db_reserve_m625_upgrade";
const roles = [
  "veni_billing_executor",
  "veni_mandate_verifier",
  "veni_finance_executor",
  "veni_finance_operator",
  "veni_payment_executor",
  "veni_payment_worker",
  "veni_payment_ingress",
  "veni_payment_reviewer",
  "veni_entitlement_executor",
  "veni_entitlement_consumer",
  "veni_entitlement_reviewer",
  "veni_entitlement_adapter",
  "veni_pt_executor",
  "veni_pt_dispatch",
  "veni_pt_ingress",
  "veni_pt_verify",
  "veni_pt_refund",
];
const clone = "m625_commercial_" + randomUUID().replaceAll("-", "");
const q = (value) => "'" + uuid(value) + "'";
function command(bin, args, input, label) {
  const result = spawnSync(bin, args, {
    encoding: "utf8",
    input,
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) {
    const detail =
      result.stderr
        .split(/\r?\n/)
        .find((line) => line.includes("ERROR:") || line.includes("error:")) ??
      "command failed";
    throw Error(label + " " + detail.slice(0, 230));
  }
  return result.stdout.trim();
}
const docker = (args, input, label) =>
  command("docker", ["exec", "-i", container, ...args], input, label);
const db = (s, label = "fixture SQL") =>
  docker(
    [
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      clone,
    ],
    s,
    label,
  );
const source = (file) =>
  command(
    "git",
    ["-C", repo, "show", pin + ":" + file],
    undefined,
    "pinned source",
  );
const organizationalTargets = [randomUUID(), randomUUID()];
assert.equal(
  sql(
    "select count(*) from pg_roles where rolname=any(array[" +
      roles.map((r) => "'" + r + "'").join(",") +
      "])",
  ),
  "0",
);
if (preflight)
  assert.equal(
    sql("select count(*) from pg_roles where rolname='reserve_dispatcher'"),
    "0",
  );
const [buyer, child, second] = await Promise.all([
  newUser(),
  newUser(),
  newUser(),
]);
const verified = await ok(
  await request("/auth/v1/user", {
    headers: { Authorization: "Bearer " + buyer.token },
  }),
);
assert.equal(verified.id, buyer.id);
const claims = JSON.parse(Buffer.from(buyer.token.split(".")[1], "base64url"));
assert.equal(claims.sub, buyer.id);
assert.equal(claims.role, "authenticated");
assert.ok(!claims.client_id);
function direct(statement) {
  // The database clone preserves the verified login and actual provider session.
  return db(
    "begin;set local role authenticated;set local request.jwt.claims='" +
      JSON.stringify(claims).replaceAll("'", "''") +
      "';" +
      statement +
      ";commit;",
  );
}
docker(
  ["createdb", "-U", "supabase_admin", "-T", "template0", clone],
  undefined,
  "create empty clone",
);
try {
  const archive = "/tmp/" + clone + ".dump";
  const donor = integrated ? container : "supabase_db_reserve_m624_ops";
  const version = command(
    "docker",
    [
      "exec",
      donor,
      "psql",
      "-XAtU",
      "postgres",
      "-c",
      "select count(*) from supabase_migrations.schema_migrations",
    ],
    undefined,
    "verify v56 donor",
  );
  assert.equal(version, activation ? "60" : preflight ? "59" : "56");
  const schemaArchive = "/tmp/" + clone + "-schema.dump";
  const schema = spawnSync(
    "docker",
    [
      "exec",
      donor,
      "pg_dump",
      "-Fc",
      "-s",
      "--no-publications",
      "--no-subscriptions",
      "-U",
      "supabase_admin",
      "postgres",
    ],
    { maxBuffer: 32 * 1024 * 1024 },
  );
  assert.equal(schema.status, 0);
  docker(
    ["sh", "-ec", 'cat > "$1"', "copy-schema", schemaArchive],
    schema.stdout,
    "copy v56 schema",
  );
  docker(
    [
      "pg_dump",
      "-U",
      "supabase_admin",
      "-Fc",
      "-a",
      "--exclude-schema=realtime",
      ...(integrated
        ? []
        : ["--exclude-table=reserve_internal.named_desk_envelopes"]),
      "--exclude-table-data=supabase_migrations.schema_migrations",
      "-f",
      archive,
      "postgres",
    ],
    undefined,
    "dump synthetic records",
  );
  try {
    const restore = (file, section) =>
      docker(
        [
          "pg_restore",
          "--exit-on-error",
          "--section=" + section,
          "-U",
          "supabase_admin",
          "-d",
          clone,
          file,
        ],
        undefined,
        "restore " + section,
      );
    restore(schemaArchive, "pre-data");
    restore(archive, "data");
    const ledger = command(
      "docker",
      [
        "exec",
        donor,
        "pg_dump",
        "--data-only",
        "--table=supabase_migrations.schema_migrations",
        "-U",
        "supabase_admin",
        "postgres",
      ],
      undefined,
      "v56 version data",
    );
    db(ledger, "restore v56 ledger");
    // The upstream order scenario uses two existing school records. Restore
    // synthetic school identities as source data with no product memberships.
    for (const organizationId of organizationalTargets) {
      db(
        `insert into performance.organizations(id,name,kind,created_by) values(${q(organizationId)},'Synthetic school','School',${q(second.id)})`,
      );
    }
    restore(schemaArchive, "post-data");
  } finally {
    docker(
      ["rm", "-f", archive, schemaArchive],
      undefined,
      "clear ephemeral dumps",
    );
  }
  assert.equal(
    db("select count(*) from auth.users where id=" + q(buyer.id)),
    "1",
  );
  for (const row of manifest.commercial) {
    const data =
      command(
        "git",
        ["-C", repo, "show", pin + ":" + row.file],
        undefined,
        "commercial migration",
      ) + "\n";
    assert.equal(
      createHash("sha256").update(data.replaceAll("\r\n", "\n")).digest("hex"),
      row.sqlLFsha256,
      row.file,
    );
    db(data, row.file);
  }
  // Positive order/finance scenarios from commercial-orders.mjs and commercial-finance.mjs.
  const supplier = db(
    "insert into veni_billing.supplier(legal_name,jurisdiction) values('Synthetic Veni','ZA') returning id",
  );
  db(`insert into veni_billing.supplier_revision(supplier_id,effective_from,registered_name,tax_status,verification)
    values(${q(supplier)},'2000-01-01 UTC','Synthetic review supplier','unverified',gen_random_uuid());
    insert into veni_orders.product values ('performance'),('synthetic_fixture');
    insert into veni_orders.capability values ('performance','workspace'),('synthetic_fixture','dependent_demo');`);
  const personal = direct(
    "select public.commercial_open_personal(" + q(supplier) + ")",
  );
  const dependent = db(
    "select veni_billing.ensure_person(" + q(child.id) + ")",
  );
  const proof = randomUUID();
  db(
    `insert into veni_billing.dependent_beneficiary(account_id,person_id,verification) values(${q(personal)},${q(dependent)},${q(proof)})`,
  );
  function organization(account) {
    const org = db(
      "insert into veni_account_entitlements.organizations values(gen_random_uuid()) returning id",
    );
    const payer = db(
      `select veni_billing.open_organisation(${q(supplier)},${q(org)},${q(account.id)},gen_random_uuid())`,
    );
    const customer = db(
      "select customer_id from veni_billing.account where id=" + q(payer),
    );
    const operational = organizationalTargets[account === buyer ? 0 : 1];
    return { org, payer, customer, operational };
  }
  const a = organization(buyer),
    b = organization(second);
  const binding =
    db(`insert into veni_billing.environment(account_id,customer_id,organisation_id,performance_org,verification)
    values(${q(a.payer)},${q(a.customer)},${q(a.org)},${q(a.operational)},gen_random_uuid()) returning id`);
  function purchase(product, cap, subject, payer, beneficiary) {
    const offer = db(
      `insert into veni_orders.offer(supplier,product,capability,plan_code) values(${q(supplier)},'${product}','${cap}','fixture') returning id`,
    );
    const price =
      db(`insert into veni_orders.price_revision(offer,version,description,terms,cadence,subject,valid_during,currency,unit_minor,tax_rule,tax_bps)
      values(${q(offer)},1,'Synthetic plan','Synthetic terms v1','monthly','${subject}',tstzrange('2000-01-01 UTC',null,'[)'),'ZAR',101,'synthetic_inclusive_v1',2000) returning id`);
    db(
      `insert into veni_orders.release values(${q(offer)},clock_timestamp(),'published')`,
    );
    const key = direct(
      `select scope_key from public.commercial_available_prices(${q(payer)},${q(beneficiary)}) where price=${q(price)}`,
    );
    assert.match(key, /^[0-9a-f]{64}$/);
    const lines = JSON.stringify([
      { scope_key: key, price, beneficiary, quantity: 1 },
    ]);
    const stmt = `select public.commercial_place_order(${q(payer)},${q(randomUUID())},${q(supplier)},'ZAR','${lines}'::jsonb)`;
    const receipt = JSON.parse(direct(stmt));
    assert.deepEqual(JSON.parse(direct(stmt)), receipt);
    return uuid(receipt.id);
  }
  purchase("performance", "workspace", "environment", a.payer, binding);
  const family = purchase(
    "synthetic_fixture",
    "dependent_demo",
    "dependent",
    personal,
    dependent,
  );
  db(
    `update veni_billing.environment set account_id=${q(b.payer)},customer_id=${q(b.customer)},organisation_id=${q(b.org)},performance_org=${q(b.operational)},verification=gen_random_uuid() where id=${q(binding)}`,
  );
  const day = "(now() at time zone 'UTC')::date";
  const book = db(
    `insert into veni_finance.book(supplier,currency,policy) values(${q(supplier)},'ZAR','synthetic_accrual_v1') returning id`,
  );
  db(`insert into veni_finance.period(book,days) values(${q(book)},daterange(${day},${day}+31,'[)'));
    insert into veni_finance.legal_revision(supplier,valid_from,legal_name,address,verification) values(${q(supplier)},${day},'Synthetic Supplier Ltd','Fixture address A',gen_random_uuid());
    insert into veni_finance.legal_revision(customer,valid_from,legal_name,address,verification) select distinct customer,${day},'Synthetic buyer','Fixture address B',gen_random_uuid() from veni_orders.purchase;`);
  // This fixture role and its book authority exist only for this clone.
  const operator = clone + "_operator";
  db(
    `create role ${operator} nologin; grant veni_finance_operator to ${operator};insert into veni_finance.authority values(${q(book)},'${operator}','issue')`,
  );
  try {
    const fact =
      db(`insert into veni_finance.evidence(book,kind,external_ref,purchase,amount,effective_on,policy,reason,proof_sha256,unconditional_right)
      select ${q(book)},'issue','fixture',id,total_minor,${day},'synthetic_accrual_v1','Synthetic reviewed issue fixture',encode(sha256('SYNTHETIC fixture'::bytea),'hex'),true from veni_orders.purchase where id=${q(family)} returning id`);
    const receipt = JSON.parse(
      db(
        `set session authorization ${operator};select veni_finance.execute_fact(${q(book)},${q(fact)},${q(randomUUID())})`,
      ),
    );
    assert.ok(receipt.document);
    db(
      `delete from veni_billing.dependent_beneficiary where account_id=${q(personal)} and person_id=${q(dependent)};delete from auth.users where id=${q(buyer.id)}`,
    );
    const verify = () => {
      for (const file of [
        "commercial-orders-check.sql",
        "commercial-finance-check.sql",
      ]) {
        const line = db(source("tests/integration/" + file), file);
        assert.match(line, /PASS /);
        console.log(file, line);
      }
    };
    verify();
    const facts = () =>
      db(`select jsonb_build_array(
      (select md5(string_agg(to_jsonb(x)::text,'' order by id)) from veni_orders.purchase x),
      (select md5(string_agg(to_jsonb(x)::text,'' order by purchase,position)) from veni_orders.order_line x),
      (select md5(string_agg(to_jsonb(x)::text,'' order by id)) from veni_finance.document x),
      (select md5(string_agg(to_jsonb(x)::text,'' order by document,position)) from veni_finance.document_line x))`);
    const releaseCandidate=process.argv.includes("--release-candidate");
    if (releaseCandidate) {
      db("insert into veni_orders.product values('reserve') on conflict do nothing; insert into veni_orders.capability values('reserve','workspace') on conflict do nothing");
      const decision=JSON.parse(db("set role veni_entitlement_adapter;select veni_entitlement.decide('reserve','workspace',gen_random_uuid())"));
      assert.equal(decision.status,"DENIED");
      uuid(decision.decision);
    }
    const preservedAuthority = () => db(`select jsonb_build_array(
      (select md5(jsonb_agg(to_jsonb(d) order by id)::text) from veni_entitlement.access_decision d),
      (select md5(jsonb_agg(to_jsonb(o) order by id)::text) from performance.organizations o))`);
    const authorityBefore=releaseCandidate ? preservedAuthority() : null;
    const baseline = facts();
    const roleMemberships=()=>db("select coalesce(jsonb_agg(to_jsonb(m) order by roleid,member,grantor),'[]') from pg_auth_members m");
    const originalMemberships=activation ? roleMemberships() : null;
    const grantChecks = preflight
      ? (await import("./installation/commercial-grants.mjs")).commercialGrants(
          {
            db,
            source,
            book,
            supplier,
            organization,
            q,
            clone,
            customers: JSON.parse(readFileSync(0, "utf8")),
          },
        )
      : null;
    grantChecks?.();
    for (const file of activation ? ["20261212105105_reserve_commercial_pilot.sql", ...(process.argv.includes("--release-candidate") ? ["20261214034222_reserve_release_boundary.sql","20261217060200_reserve_recurring_appointments.sql", ...(colours ? ["20261224090000_reserve_practitioner_colours.sql", ...(ordering ? ["20261226123000_reserve_agenda_order.sql"] : [])] : [])] : [])] : preflight
      ? ["20261211102752_reserve_staff_dispatch.sql"]
      : [
          "20261206031848_reserve_scoped_projection.sql",
          "20261206032629_reserve_named_desk_coordination.sql",
          "20261206041730_reserve_operator_choice_scope.sql",
        ]) {
      const migration=readFileSync("integration/veni-publishing/supabase/migrations/"+file,"utf8").replaceAll("\r\n","\n");
      console.log("Finance clone applying",file,createHash("sha256").update(migration).digest("hex"));
      db(migration,file);
      assert.equal(facts(), baseline);
      if(releaseCandidate) assert.equal(preservedAuthority(),authorityBefore,"Preserve existing immutable decisions and Performance organisations");
      if(activation)assert.equal(roleMemberships(),originalMemberships,"Preserve cluster role membership and grantors");
    }
    if(releaseCandidate){
      assert.equal(db("select to_regprocedure('public.reserve_series_plan(uuid,uuid,text,jsonb)') is not null and to_regclass('reserve_internal.series_results') is not null and to_regprocedure('reserve_internal.manage_workspace(uuid,uuid,integer,text,uuid,text)') is not null"),"t","Final recurring revision must be present");
      console.log("PASS finance clone", ordering ? "v73" : colours ? "v72" : "v71", "purchases and lines, documents and lines, decisions, Performance organisations, role memberships and grantors unchanged.");
    }
    verify();
    grantChecks?.(true);
    console.log(
      "Preserved",
      db("select count(*) from veni_orders.purchase"),
      "purchases and",
      db(
        "select count(*) from veni_finance.document d join veni_billing.party p on p.id=(d.customer_snapshot->>'customer')::uuid where p.login_id is null",
      ),
      "detached financial document",
    );
  } finally {
    db(`revoke veni_finance_operator from ${operator};drop role ${operator}`);
  }
} finally {
  docker(
    ["dropdb", "-U", "supabase_admin", clone],
    undefined,
    "dispose owned clone",
  );
  docker(
    [
      "psql",
      "-XqAt",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
    ],
    "drop role if exists " +
      (preflight
        ? [
            ...roles,
            "reserve_dispatcher",
            clone + "_review",
            clone + "_consume",
          ]
        : roles
      ).join(",") +
      ";",
    "dispose owned fixture roles",
  );
}
