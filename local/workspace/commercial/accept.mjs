import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import console from "node:console";
import process from "node:process";
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { URL } from "node:url";
import { execFileSync } from "node:child_process";
import {
  approveClient,
  authorize,
  localProvider,
  newUser,
  observeFixtureSql,
  ok,
  registerClient,
  request,
  rpc,
  signIn,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { officerOperation } from "../../../operations/commercial/officer.mjs";
import { connectLocal, review } from "./authority.mjs";

const releaseCandidate = process.argv.includes("--release-candidate");
const ordering = process.argv.includes("--agenda-order");
const colours = ordering || process.argv.includes("--practitioner-colours");
const human = process.argv.includes("--human-walkthrough");
assert.ok(!human || releaseCandidate);
if (colours) assert.ok(releaseCandidate && !human && !process.argv.includes("--browser"));
assert.equal(
  sql("select count(*) from supabase_migrations.schema_migrations"),
  ordering ? "73" : colours ? "72" : releaseCandidate ? "71" : "69",
);
if (releaseCandidate) {
  const inventory = JSON.parse(
    readFileSync("docs/engineering/m6-30/rpc-inventory.json", "utf8"),
  );
  Object.values(inventory)[0].push("series_plan");
  const reviewed = new Set(Object.values(inventory).flat());
  const exposed = JSON.parse(
    sql(
      "select json_agg(distinct p.proname) from pg_proc p where p.pronamespace='public'::regnamespace and left(p.proname,8)='reserve_' and has_function_privilege('authenticated',p.oid,'execute')",
    ),
  );
  assert.deepEqual(
    exposed.filter((name) => !reviewed.has(name.slice(8))),
    [],
    "Every exposed Reserve RPC requires a reviewed release classification",
  );
  for (const name of Object.values(inventory)[0]) {
    assert.equal(
      sql(
        "select bool_and(prosrc ~ 'reserve_internal[.](operational_workspace|release_operational_write)') from pg_proc where pronamespace='public'::regnamespace and proname='reserve_" +
          name +
          "'",
      ),
      "t",
    );
  }
  console.log(
    "PASS release inventory",
    exposed.length,
    "authenticated Reserve RPC names",
  );
}
const proof = (v) => createHash("sha256").update(v).digest("hex");
const client = await registerClient();
approveClient(client);
const supplier = uuid(
  sql(
    "insert into veni_billing.supplier(legal_name,jurisdiction) values('Synthetic M629 supplier','ZA') returning id",
  ),
);
const book = uuid(
  sql(
    "insert into veni_finance.book(supplier,currency,policy) values('" +
      supplier +
      "','ZAR','synthetic_accrual_v1') returning id",
  ),
);
const gateway = randomBytes(32).toString("hex");
sql(
  "insert into reserve_internal.desk_gateway(verifier) values(decode('" +
    proof(gateway) +
    "','hex'));insert into veni_orders.product values('reserve') on conflict do nothing;insert into veni_orders.capability values('reserve','workspace') on conflict do nothing",
);
// Only the platform bootstrap uses the local cluster custodian. Its credential
// is never passed to an applicant, reviewer, consumer or Worker.
const privilegedActions = [];
let measuring = false;
function observeSql(statement) {
  if (!measuring) return;
  const read = /^select (count\(\*\)|status) from [a-z_]+\.[a-z_]+[^;]*$/i.test(
    statement.trim(),
  );
  privilegedActions.push({
    kind: read ? "inspection" : "technical",
    digest: proof(statement),
  });
}
function platform(statement, deniedProbe = false) {
  if (measuring && deniedProbe)
    privilegedActions.push({ kind: "denied probe", digest: proof(statement) });
  else observeSql(statement);
  const project = localProvider.origin.endsWith(":62921")
    ? "reserve_m629_local"
    : "reserve_m32_local";
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      "supabase_db_" + project,
      "psql",
      "-XAtq",
      "-v",
      "ON_ERROR_STOP=1",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
    ],
    { input: statement, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] },
  ).trim();
}
const measureExpiry = process.argv.includes("--expiry");
const window = measureExpiry
  ? "5 minutes"
  : releaseCandidate
    ? "40 days"
    : "1 hour";
const policy = uuid(
  platform(
    "insert into veni_entitlement.policy(book,product,capability,version,basis,validity,proof,rule) values('" +
      book +
      "','reserve','workspace',1,'pilot',tstzrange(now(),now()+interval '" +
      window +
      "'),'" +
      proof("disposable") +
      "','synthetic_full_invoice_hold_on_any_adjustment_v1') returning id",
  ),
);
sql(
  "insert into reserve_internal.workspace_release(policy,max_open) values('" +
    policy +
    "',2)",
);
if (releaseCandidate)
  platform(
    "insert into reserve_internal.workspace_trial_offer(policy,decision) values('" +
      policy +
      "','VR-M630-OFFER-001')",
  );
const roles = {
  verify: "veni_mandate_verifier",
  review: "veni_entitlement_reviewer",
  consume: "veni_entitlement_consumer",
};
const connections = {},
  appointed = {},
  attestations = [];
for (const [duty, group] of Object.entries(roles)) {
  const person = await newUser(),
    password = human
      ? process.env["M630_SYNTH_" + duty.toUpperCase() + "_PASSWORD"]
      : randomBytes(32).toString("hex"),
    principal = "m629_" + duty;
  assert.match(password ?? "", /^[0-9a-f]{64}$/);
  assert.ok(
    !Object.values(connections).some(
      (dsn) => new URL(dsn).password === password,
    ),
  );
  appointed[duty] = person;
  sql(
    "create role " +
      principal +
      " login password '" +
      password +
      "';grant " +
      group +
      " to " +
      principal +
      (releaseCandidate
        ? " with inherit false, set false; grant usage on schema reserve_internal to " +
          principal +
          "; grant execute on function reserve_internal.workspace_review_queue(),reserve_internal.workspace_review(uuid,text,uuid,text) to " +
          principal
        : "") +
      ";insert into reserve_internal.workspace_reviewers values('" +
      principal +
      "','" +
      uuid(person.id) +
      "','" +
      duty +
      "')",
  );
  if (releaseCandidate && duty === "review")
    sql(
      "grant execute on function reserve_internal.workspace_management_queue(),reserve_internal.manage_workspace(uuid,uuid,integer,text,uuid,text) to m629_review",
    );
  const duties =
    duty === "review"
      ? ["review", "manage"]
      : duty === "consume"
        ? ["consume"]
        : [];
  for (const right of duties)
    platform(
      "insert into veni_entitlement.authority values('" +
        book +
        "','" +
        principal +
        "','" +
        right +
        "')",
    );
  connections[duty] =
    "postgresql://" +
    principal +
    ":" +
    password +
    "@127.0.0.1:" +
    (Number(new URL(localProvider.origin).port) + 1) +
    "/postgres";
}
const sessions = releaseCandidate
  ? await (
      await import("./officer-tls.mjs")
    ).namedOfficers(localProvider.origin, connections)
  : null;
let canonicalLifecycle;
const canonicalCases = {};
if (releaseCandidate) {
  const secret = randomBytes(32).toString("hex");
  platform(
    "create role m630_lifecycle login password '" +
      secret +
      "'; grant veni_entitlement_reviewer to m630_lifecycle; insert into veni_entitlement.authority values('" +
      book +
      "','m630_lifecycle','manage')",
  );
  // Independent Commercial principals let the qualification create a real
  // overlapping grant outside Reserve's review path.
  for (const duty of ["review", "consume"]) {
    const principal = "m630_canonical_" + duty;
    const password = randomBytes(32).toString("hex");
    platform(
      "create role " +
        principal +
        " login password '" +
        password +
        "'; grant " +
        roles[duty] +
        " to " +
        principal +
        "; insert into veni_entitlement.authority values('" +
        book +
        "','" +
        principal +
        "','" +
        duty +
        "')",
    );
    canonicalCases[duty] =
      "postgresql://" +
      principal +
      ":" +
      password +
      "@127.0.0.1:" +
      (Number(new URL(localProvider.origin).port) + 1) +
      "/postgres";
  }
  canonicalLifecycle =
    "postgresql://m630_lifecycle:" +
    secret +
    "@127.0.0.1:" +
    (Number(new URL(localProvider.origin).port) + 1) +
    "/postgres";
}
console.log(
  "Platform bootstrap complete before customer signup: one gateway, client, supplier, book, finite pilot policy, two places and three independent officers.",
);
const fields = {
  label: null,
  account_id: null,
  first_seat: null,
  second_seat: null,
  operation: null,
};
const setup = (u, t, action, fields2 = {}) =>
  action === "activate"
    ? rpc(u.access, "activate_private_workspace", {
        target: t,
        operation: fields2.operation ?? randomUUID(),
      })
    : rpc(u.access, "workspace_setup", {
        target: t,
        ...fields,
        action,
        operation: action === "status" ? null : randomUUID(),
        ...fields2,
      });
const management=[];
async function consoleDecision(target, grant, action) {
  const { manageConsole }=await import("./officer-tls.mjs");
  const evidence=await manageConsole(connections.review,target,grant,action);
  management.push(evidence);
  return evidence;
}
async function boundDecision(action,application,beforeCommit) {
  const grants=(await sessions.review.query("select * from reserve_internal.workspace_management_queue() where application=$1",[application])).rows;
  assert.equal(grants.length,1);
  const evidence={application,action,grant:grants[0].grant_id,revision:grants[0].revision,reference:randomUUID(),reason:beforeCommit?"Controlled contention":"Resume after contention"};
  const digest=proof(JSON.stringify(evidence));
  const result=await review(connections.review,action,application,evidence.reference,digest,beforeCommit,evidence);
  assert.equal(result,evidence.grant);
  management.push(evidence);
}
async function officer(duty, action, target) {
  const key = randomUUID();
  const queued = (
    sessions
      ? await officerOperation(sessions[duty])
      : await review(connections[duty], "list")
  ).find((item) => item.application === target);
  assert.ok(queued, "Independent officer can identify the submitted business");
  const attestation = {
    reference: key,
    decision: "VR-M629-SYNTH-001",
    officer: appointed[duty].id,
    duty,
    action,
    application: target,
    applicant: uuid(queued.applicant),
    organisation: queued.organisation,
    payer: queued.selected_payer,
  };
  assert.notEqual(attestation.officer, attestation.applicant);
  attestations.push(attestation);
  const negative = sessions && ["reject", "decline"].includes(action);
  if (negative)
    Object.assign(attestation, {
      reason: "Synthetic adverse decision",
      sourceDigest: proof("case file"),
    });
  const evidence = proof(JSON.stringify(attestation));
  const decide = (digest) =>
    sessions
      ? officerOperation(sessions[duty], {
          application: target,
          action,
          reference: key,
          digest,
        })
      : review(connections[duty], action, target, key, digest);
  if (negative) {
    // Lose the committed reply, then reconnect through the actual CLI with
    // the original decision bytes. A changed proof must still conflict.
    await decide(evidence);
    const { recoverConsole } = await import("./officer-tls.mjs");
    await recoverConsole(connections[duty], attestation);
  }
  const receipt = await decide(evidence);
  if (sessions) uuid(receipt);
  if (negative) assert.equal(receipt, key);
  assert.equal(await decide(evidence), receipt);
  await assert.rejects(decide(proof("different")));
  return receipt;
}
const journeyBrowser =
  human || process.argv.includes("--browser")
    ? await (
        await import("./browser.mjs")
      ).startJourneyBrowser(client, gateway, human)
    : null;
async function checkReturn(target) {
  for (const [duty, action] of [
    ["verify", "verify"],
    ["review", "approve"],
    ["consume", "consume"],
  ]) {
    const queue = await officerOperation(sessions[duty]);
    assert.ok(
      !queue.some((r) => r.application === target),
      "Return must not enter an approval queue",
    );
    await assert.rejects(
      officerOperation(sessions[duty], {
        application: target,
        action,
        reference: randomUUID(),
        digest: proof("return is not review"),
      }),
      { code: "42501" },
    );
  }
}
async function lifecycleChange(grant, action, revision) {
  const authority = await connectLocal({
    connectionString: canonicalLifecycle,
  });
  try {
    const { rows } = await authority.query(
      "select veni_entitlement.change_state($1,$2,$3,$4,$5,$6,$7) revision",
      [
        book,
        grant,
        revision,
        action,
        randomUUID(),
        "Synthetic withdrawal lifecycle",
        proof(action),
      ],
    );
    assert.equal(rows[0].revision, revision + 1);
  } finally {
    await authority.end();
  }
}
async function qualify() {
  const practices = [];
  for (const [i, name] of [
    colours ? "Jacaranda Studio" : "Synthetic Meridian Optics",
    "Synthetic Fern Music School",
  ].entries()) {
    const start = privilegedActions.length;
    measuring = true;
    observeFixtureSql(observeSql);
    const ui = await journeyBrowser?.signup();
    let originalDeadline;
    const compareZones = ui && releaseCandidate && i === 0;
    let worker;
    const practice = await configurePractice(ordering && !i ? 5 : 2, {
      client,
      name,
      owner: ui?.owner,
      createOwnerDraft: ui?.createOwnerDraft,
      saveUtc: compareZones
        ? async (target, name) => {
            const page = ui.page;
            const overview = new URL(
              "/app/tenants/" + target + "/overview",
              page.url(),
            );
            await page.goto(new URL("settings", overview).href);
            await page.getByLabel("display name", { exact: true }).fill(name);
            await page.getByLabel("timezone", { exact: true }).fill("UTC");
            await page
              .getByRole("button", {
                name: "Save business settings",
                exact: true,
              })
              .click();
            await page
              .getByText("Saved revision 1.", { exact: true })
              .waitFor();
            await page.screenshot({ path: ".tmp/m629-reception-settings.png" });
            await page.goto(overview.href);
          }
        : undefined,
      inspectUtc: compareZones
        ? async (owner, target) => {
            const status = await ok(await setup(owner, target, "status"));
            assert.equal(status.business_timezone, "UTC");
            assert.equal(status.trial_expires_at, originalDeadline);
            await journeyBrowser.checkDeadline(
              ui.page,
              originalDeadline,
              "UTC",
              "UTC",
            );
          }
        : undefined,
      longService: releaseCandidate,
      timezone: ordering ? (await import("./agenda-zone.mjs")).zone : undefined,
      practitioners: ordering && !i ? ["Zola", "Amina", "Amina", "Éva 2", "eva 10"] : colours ? ["Zola", "Amina"] : undefined,
      services: i
        ? ["Piano lesson", "Theory tutorial"]
        : colours ? ["Consultation", "Studio session"] : ["Sight assessment", "Lens fitting"],
      async activateOwner(owner, target) {
        const initial = await ok(await setup(owner, target, "status"));
        assert.equal(initial.phase, "draft");
        if (releaseCandidate) {
          assert.equal(
            sql(
              "select count(*) from reserve_internal.workspace_places where tenant='" +
                uuid(target) +
                "'",
            ),
            "0",
          );
          assert.equal(
            (
              await rpc(owner.access, "creation_choices", {
                target,
                service: null,
                location: null,
                after_id: null,
              })
            ).status,
            403,
          );
          const legacy = await rpc(
            owner.access,
            "activate_business_onboarding",
            { target, review_key: "unconfirmed" },
          );
          const legacyResult = await legacy.json();
          assert.ok(!legacy.ok || legacyResult?.status !== "ACTIVE");
          assert.throws(() =>
            platform(
              "begin; update reserve.tenants set status='ACTIVE' where id='" +
                uuid(target) +
                "';commit",
              true,
            ),
          );
          assert.throws(
            () =>
              platform(
                "select reserve_internal.guest_issue('" +
                  uuid(target) +
                  "',repeat('a',64),'new@example.invalid','INSTANT')",
                true,
              ),
            /public_booking_unavailable/,
          );
          assert.equal(
            sql(
              "select count(*) from reserve_internal.guest_challenges where tenant_id='" +
                uuid(target) +
                "'",
            ),
            "0",
          );
          assert.equal(
            sql(
              "select status from reserve.tenants where id='" +
                uuid(target) +
                "'",
            ),
            "SETUP",
          );
        }
        assert.deepEqual(initial.accounts, []);
        if (ui) {
          await ui.page.getByLabel("Organisation name").fill(name);
          if (!i)
            await ui.page.route(
              "**/api/workspace/tenants/" + target + "/setup",
              async (route) => {
                const persisted = await route.fetch();
                assert.ok(persisted.ok());
                await route.abort("failed");
              },
              { times: 1 },
            );
          await ui.page
            .getByRole("button", { name: "Request organisation verification" })
            .click();
          if (!i) {
            await ui.page
              .getByText("Check the saved status before retrying.", {
                exact: true,
              })
              .waitFor();
            await ui.page
              .getByRole("button", { name: "Refresh setup status" })
              .click();
          }
          await ui.page
            .getByText(/awaiting independent verification/)
            .waitFor();
          await ui.page.reload();
          await ui.page
            .getByText(/awaiting independent verification/)
            .waitFor();
        }
        const form = { label: name, operation: randomUUID() };
        const applied = await ok(
          await setup(owner, target, ui ? "status" : "apply", ui ? {} : form),
        );
        assert.equal(applied.phase, "verification");
        owner.access = await authorize(client, await signIn(owner));
        assert.deepEqual(
          await ok(
            await setup(owner, target, ui ? "status" : "apply", ui ? {} : form),
          ),
          applied,
        );
        assert.equal((await setup(owner, target, "activate")).ok, false);
        const queue = await review(connections.verify, "list");
        assert.ok(queue.some((row) => row.application === target));
        await assert.rejects(
          review(
            connections.consume,
            "verify",
            target,
            randomUUID(),
            proof("wrong duty"),
          ),
        );
        if (!i) {
          await officer("verify", "reject", target);
          assert.equal(
            (await ok(await setup(owner, target, "status"))).phase,
            "declined",
          );
          assert.equal(
            (await ok(await setup(owner, target, "resubmit"))).phase,
            "verification",
          );
        } else {
          assert.equal(
            (await ok(await setup(owner, target, "withdraw"))).phase,
            "withdrawn",
          );
          await assert.rejects(
            review(
              connections.verify,
              "verify",
              target,
              randomUUID(),
              proof("withdrawn"),
            ),
          );
          assert.equal(
            (await ok(await setup(owner, target, "resubmit"))).phase,
            "verification",
          );
        }
        await officer("verify", "verify", target);
        assert.equal(
          (await ok(await setup(owner, target, "status"))).phase,
          "review",
        );
        await officer("review", "approve", target);
        assert.equal(
          (await ok(await setup(owner, target, "status"))).phase,
          "consumption",
        );
        const grant = await officer("consume", "consume", target);
        if (releaseCandidate) {
          const status = async () => ok(await setup(owner, target, "status"));
          assert.equal((await status()).phase, "eligible");
          if (ui) {
            await ui.page
              .getByRole("button", { name: "Refresh setup status" })
              .click();
            await ui.page
              .getByRole("button", { name: "Activate private workspace" })
              .waitFor();
            await ui.page
              .getByRole("button", {
                name: "Withdraw application and close reception",
              })
              .click();
            await ui.page
              .getByRole("button", { name: "Resume approved setup" })
              .waitFor();
          } else await ok(await setup(owner, target, "withdraw"));
          assert.equal((await status()).phase, "paused_setup");
          if (i) {
            const saved=await consoleDecision(target,grant,"suspend");
            const stale={...saved,action:"resume",reference:randomUUID(),digest:proof("stale")};
            await assert.rejects(officerOperation(sessions.review,stale),{code:"PT409"});
            assert.equal((await status()).phase, "suspended");
            assert.equal((await setup(owner, target, "return")).ok, false);
            await consoleDecision(target,grant,"resume");
            assert.equal((await status()).phase, "paused_setup");
          }
          assert.equal((await setup(owner, target, "resubmit")).ok, false);
          if (ui) {
            await ui.page
              .getByRole("button", { name: "Resume approved setup" })
              .click();
            await ui.page
              .getByRole("button", { name: "Activate private workspace" })
              .waitFor();
          } else await ok(await setup(owner, target, "return"));
          assert.equal((await status()).trial_expires_at, null);
          assert.equal(
            sql(
              "select count(*) from reserve_internal.workspace_places where tenant='" +
                uuid(target) +
                "'",
            ),
            "0",
          );
          await checkReturn(target);
        }
        assert.equal(
          (await ok(await setup(owner, target, "status"))).phase,
          "eligible",
        );
        if (ui) {
          await ui.page
            .getByRole("button", { name: "Refresh setup status" })
            .click();
          await ui.page
            .getByRole("button", { name: "Activate private workspace" })
            .click();
          await ui.page.getByLabel("First reception employee").waitFor();
        }
        const activated = await ok(
          await setup(owner, target, ui ? "status" : "activate"),
        );
        assert.equal(activated.phase, "configuration");
        if (releaseCandidate) {
          originalDeadline = activated.trial_expires_at;
          assert.ok(Date.parse(originalDeadline) > Date.now());
          console.log(
            "PASS withdrawal after consumption, return without a place or clock, first activation.",
          );
        }
      },
      registerCustomer: ui
        ? async (profile, request_key) => {
            const { review } = await worker("creation/register-review", {
              profile,
              request_key,
              after_id: null,
            });
            const result = await worker("creation/register", {
              profile,
              request_key,
              review,
            });
            assert.deepEqual(
              await worker("creation/register", {
                profile,
                request_key,
                review,
              }),
              result,
            );
            return uuid(result.customer_id);
          }
        : undefined,
      async openReception({ owner, target, first }) {
        if (releaseCandidate) {
          assert.equal(
            sql(
              "select count(*) from reserve_internal.desk_installations where tenant='" +
                uuid(target) +
                "'",
            ),
            "0",
          );
          assert.equal(
            (
              await rpc(owner.access, "creation_choices", {
                target,
                service: null,
                location: null,
                after_id: null,
              })
            ).status,
            403,
          );
        }
        const { seats } = await ok(await setup(owner, target, "status"));
        if (compareZones) {
          const rendered = [];
          for (const zone of ["Africa/Johannesburg", "UTC", "America/New_York"])
            rendered.push(
              await journeyBrowser.checkDeadline(
                ui.page,
                originalDeadline,
                "Africa/Johannesburg",
                zone,
              ),
            );
          assert.equal(new Set(rendered).size, 1);
          console.log(
            "PASS same stored cancellation deadline rendered in UTC and Johannesburg settings across three browser zones.",
          );
        }
        assert.equal(seats.length, 2);
        if (ui) {
          await ui.page
            .getByRole("button", { name: "Refresh setup status" })
            .click();
          await ui.page
            .getByLabel("First reception employee")
            .selectOption(seats[0].id);
          await ui.page
            .getByLabel("Second reception employee")
            .selectOption(seats[1].id);
          await ui.page
            .getByRole("button", { name: "Open staff-only reception" })
            .click();
          await ui.page
            .getByText("Your staff-only reception is open.")
            .waitFor();
          await ui.page
            .locator(".ws-context")
            .filter({ hasText: "ACTIVE · Africa/Johannesburg" })
            .waitFor();
          assert.equal(
            (await ui.page.locator(".ws-business").innerText()).trim(),
            name,
          );
          worker = await journeyBrowser.operator(first, target);
          await ui.page.screenshot({
            path: ".tmp/m629-reception-" + i + ".png",
          });
        }
        assert.equal(
          (
            await ok(
              await setup(
                owner,
                target,
                ui ? "status" : "open",
                ui ? {} : { first_seat: seats[0].id, second_seat: seats[1].id },
              ),
            )
          ).phase,
          "open",
        );
      },
    });
    practice.originalDeadline = originalDeadline;
    practice.inspections = privilegedActions.slice(start);
    practice.worker = worker;
    practices.push(practice);
  }
  const [a, b] = practices;
  if (releaseCandidate) {
    assert.equal(
      sql(
        "select count(*) from reserve_internal.workspace_places where released_at is null and expires_at-activated_at<=interval '336 hours'",
      ),
      "2",
    );
  }
  assert.equal((await setup(b.owner, a.target, "status")).ok, false);
  async function offer(p, index) {
    const args = { ...p.ids, start_ms: p.day.starts[index] };
    const { review } = await p.call(p.first, "creation_review", args);
    return { ...args, review, request_key: randomUUID(), receipt_only: false };
  }
  function post(p, name, args, headers = {}) {
    return request("/rest/v1/rpc/reserve_" + name, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + p.first.access,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify(args),
    });
  }
  async function permit(p, args, command = "commit_creation") {
    const result = await ok(
      await post(
        p,
        "desk_dispatch",
        {
          target: p.target,
          command_name: command,
          operation_key: args.request_key,
          deadline_ms: Date.now() + 4500,
          recovery: false,
        },
        { "X-Reserve-Installation": gateway },
      ),
    );
    return uuid(result.permit);
  }
  const commit = (p, args, token) =>
    post(p, "commit_creation", args, { "X-Reserve-Permit": token });
  async function retryConfirmedRollback(p, command, input, key) {
    for (let request = 0; request < 2; request++) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await post(p, command, input, { "X-Reserve-Permit": key });
        if (r.ok) return ok(r);
        const failure = await r.clone().json();
        if (failure.message === "dispatch_required") break;
        if (!["40001", "40P01"].includes(failure.code)) return ok(r);
        const receipt = await p.call(p.first, command, {
          ...input,
          receipt_only: true,
        });
        if (receipt.recorded !== false) return receipt;
        if (attempt < 2) await delay(20 * (attempt + 1));
      }
      if (request === 1) break;
      // The first request has exhausted the existing three-attempt policy.
      // Use the supported settlement protocol before resubmitting the exact intent.
      await ok(
        await post(
          p,
          "desk_dispatch",
          {
            target: p.target,
            command_name: command,
            operation_key: input.request_key,
            deadline_ms: Date.now() + 4500,
            recovery: true,
          },
          { "X-Reserve-Installation": gateway },
        ),
      );
      const settled = await p.call(p.first, command, {
        ...input,
        receipt_only: true,
      });
      if (settled.recorded !== false) return settled;
      // v60 retirement covers five seconds; fresh requests use a 4.5-second budget.
      await delay(550);
      key = await permit(p, input, command);
    }
    throw Error(
      "Original-key submission exhausted after verified settlement: " + command,
    );
  }
  const originals = await Promise.all(
    practices.map(async (p) => {
      const args = await offer(p, 0);
      let result;
      if (p.worker) {
        const body = { ...args };
        delete body.target;
        delete body.receipt_only;
        await p.worker("creation/commit", body, true);
        const recovered = await p.worker("creation/receipt", body);
        assert.ok(
          recovered.appointment_id,
          "Original booking recovered after interrupted Worker response",
        );
        result = await p.call(p.first, "commit_creation", {
          ...args,
          receipt_only: true,
        });
        assert.equal(recovered.appointment_id, result.appointment_id);
      } else
        result = await retryConfirmedRollback(
          p,
          "commit_creation",
          args,
          await permit(p, args),
        );
      const recovered = await p.call(p.first, "commit_creation", {
        ...args,
        receipt_only: true,
      });
      assert.deepEqual(recovered, result);
      return { args, result };
    }),
  );
  measuring = false;
  observeFixtureSql(undefined);
  assert.deepEqual(
    privilegedActions.filter((a) => a.kind === "technical"),
    [],
  );
  async function lifecycle(p, command, body) {
    const input = {
      target: p.target,
      request_key: randomUUID(),
      receipt_only: false,
      ...body,
    };
    let receipt;
    if (p.worker) {
      const action = {
        move_scheduled_appointment: "reschedule",
        confirm_pending_appointment: "confirmation",
        check_in_appointment: "check-in",
        start_service_appointment: "start-service",
        complete_service_appointment: "complete-service",
        cancel_scheduled_appointment: "cancel",
      }[command];
      const payload = {
        request_key: input.request_key,
        expected: input.expected,
      };
      if (action === "cancel") payload.reason = input.reason;
      if (action === "reschedule")
        payload.move = {
          service: input.service,
          location: input.location,
          practitioner: input.practitioner,
          start_ms: input.start_ms,
          review: input.review,
        };
      const path = "appointments/" + input.booking + "/" + action;
      const recorded = await p.worker(path, payload);
      assert.deepEqual(await p.worker(path + "/receipt", payload), recorded);
      receipt = await p.call(p.first, command, {
        ...input,
        receipt_only: true,
      });
      assert.equal(recorded.revision, receipt.revision);
    } else
      receipt = await retryConfirmedRollback(
        p,
        command,
        input,
        await permit(p, input, command),
      );
    assert.deepEqual(
      await p.call(p.first, command, { ...input, receipt_only: true }),
      receipt,
    );
    return receipt;
  }
  if (ordering) {
    const { qualifyOrder } = await import("./agenda-order.mjs");
    return qualifyOrder({a,b,client,gateway,permit,retryConfirmedRollback,lifecycle,originals});
  }
  if (colours) {
    const { qualifyColours } = await import("./practitioner-colours.mjs");
    return qualifyColours({a, b, originals, client, gateway, permit, retryConfirmedRollback, lifecycle});
  }
  await Promise.all(
    practices.map(async (p, index) => {
      const booking = originals[index].result.appointment_id;
      const preview = await p.call(p.first, "named_move_day", {
        target: p.target,
        booking,
        expected: 1,
        on_date: p.date,
        destination: p.practitioner,
      });
      const start = preview.starts.find((x) => x !== p.day.starts[0]);
      assert.ok(start);
      let receipt = await lifecycle(p, "move_scheduled_appointment", {
        booking,
        expected: 1,
        service: p.service,
        location: p.location,
        practitioner: p.practitioner,
        start_ms: start,
        review: preview.review,
      });
      for (const cmd of [
        "confirm_pending_appointment",
        "check_in_appointment",
        "start_service_appointment",
        "complete_service_appointment",
      ]) {
        receipt = await lifecycle(p, cmd, {
          booking,
          expected: receipt.revision,
        });
      }
      const input = await offer(p, 8);
      const another = await retryConfirmedRollback(
        p,
        "commit_creation",
        input,
        await permit(p, input),
      );
      await lifecycle(p, "cancel_scheduled_appointment", {
        booking: another.appointment_id,
        expected: 1,
        reason: "OTHER",
      });
    }),
  );
  if (a.worker) {
    const { seriesBrowser } = await import("./series-browser.mjs");
    await seriesBrowser(a);
  }
  let pendingSeries, interrupted;
  if (releaseCandidate) {
    const { qualifySeries } = await import("./series.mjs");
    interrupted = await qualifySeries({
      client,post,gateway,
      settle:async (p,key)=>ok(await post(p,"desk_dispatch",{target:p.target,command_name:"commit_creation",operation_key:key,deadline_ms:Date.now()+4500,recovery:true},{"X-Reserve-Installation":gateway})),
      a,
      b,
      permit,
      commit,
      lifecycle,
      retryConfirmedRollback,
    });
    pendingSeries = interrupted.pending;
    await ok(
      await post(
        a,
        "desk_dispatch",
        {
          target: a.target,
          command_name: "commit_creation",
          operation_key: pendingSeries.request_key,
          deadline_ms: Date.now() + 4500,
          recovery: true,
        },
        { "X-Reserve-Installation": gateway },
      ),
    );
  }
  let applicants = [];
  if (releaseCandidate) {
    if (!measureExpiry)
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_places where expires_at-activated_at=interval '336 hours'",
        ),
        "2",
      );
    applicants = [a, b].map((p) => ({ owner: p.foreign, target: p.other }));
    for (const [i, p] of applicants.entries()) {
      await ok(
        await setup(p.owner, p.target, "apply", {
          label: "Synthetic capacity applicant " + i,
        }),
      );
      for (const [duty, action] of [
        ["verify", "verify"],
        ["review", "approve"],
        ["consume", "consume"],
      ])
        await officer(duty, action, p.target);
      const denied = await setup(p.owner, p.target, "activate");
      assert.equal(denied.status, 409);
      assert.equal((await denied.json()).message, "release_capacity");
    }
    assert.equal(
      sql(
        "select count(*) from reserve_internal.workspace_places where released_at is null",
      ),
      "2",
    );
  }
  if (releaseCandidate) {
    const [payer, environment] = platform(
      "select account_id,id from veni_billing.environment where reserve_business='" +
        uuid(a.target) +
        "' and active",
    )
      .split("|")
      .map(uuid);
    const reviewer = await connectLocal({
      connectionString: canonicalCases.review,
    });
    const consumer = await connectLocal({
      connectionString: canonicalCases.consume,
    });
    try {
      const decision = await reviewer.query(
        "select veni_entitlement.review($1,$2,$3,$4,$5,$6) id",
        [
          book,
          policy,
          payer,
          environment,
          proof("overlap"),
          "Synthetic independent overlapping grant",
        ],
      );
      const competing = await consumer.query(
        "select veni_entitlement.apply_instruction($1,$2) id",
        [book, decision.rows[0].id],
      );
      assert.equal(
        (await ok(await setup(a.owner, a.target, "status"))).phase,
        "ineligible",
      );
      assert.equal(
        (
          await rpc(a.first.access, "creation_choices", {
            target: a.target,
            service: null,
            location: null,
            after_id: null,
          })
        ).ok,
        false,
      );
      await lifecycleChange(competing.rows[0].id, "revoke", 0);
      assert.equal(
        (await ok(await setup(a.owner, a.target, "status"))).phase,
        "open",
      );
      console.log(
        "PASS independent overlapping canonical grant denied operational access until resolved.",
      );
    } finally {
      await Promise.all([reviewer.end(), consumer.end()]);
    }
    const firstGrant = uuid(
      sql(
        "select grant_id from reserve_internal.workspace_places where tenant='" +
          uuid(a.target) +
          "'",
      ),
    );
    for (let cycle = 0; cycle < 2; cycle++) {
      const closed = await ok(await setup(a.owner, a.target, "withdraw"));
      assert.equal(closed.phase, "closed");
      assert.equal((await setup(a.owner, a.target, "resubmit")).ok, false);
      const operation = randomUUID();
      const back = await ok(
        await setup(a.owner, a.target, "return", { operation }),
      );
      assert.deepEqual(
        await ok(await setup(a.owner, a.target, "return", { operation })),
        back,
      );
      assert.equal(back.phase, "configuration");
      assert.equal(back.trial_expires_at, a.originalDeadline);
      await checkReturn(a.target);
      const opened = await ok(
        await setup(a.owner, a.target, "open", {
          first_seat: back.seats[0].id,
          second_seat: back.seats[1].id,
        }),
      );
      assert.equal(opened.phase, "open");
      assert.equal(opened.trial_expires_at, a.originalDeadline);
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_events where action='consume' and tenant_id='" +
            uuid(a.target) +
            "'",
        ),
        "1",
      );
      assert.equal(
        sql(
          "select grant_id from reserve_internal.workspace_places where tenant='" +
            uuid(a.target) +
            "' and released_at is null and grant_id=reserve_internal.release_grant(tenant)",
        ),
        firstGrant,
      );
    }
    const afterReturn = await offer(a, 4);
    await ok(await commit(a, afterReturn, await permit(a, afterReturn)));
    console.log(
      "PASS repeated capacity return, separate approval denied, original deadline, one applicable grant, one allocation and new booking.",
    );
  }
  const delayed = await offer(a, 6),
    token = await permit(a, delayed);
  // Observe the real database lock before letting the officer commit. This is
  // test instrumentation only; neither the applicant nor the Worker holds it.
  const probe = await connectLocal({
    host: "127.0.0.1",
    port: Number(new URL(localProvider.origin).port) + 1,
    database: "postgres",
    user: "postgres",
    password: "postgres",
    connectionTimeoutMillis: 4000,
  });
  let competing;
  try {
    const duringSuspension = async () => {
        competing = commit(a, delayed, token);
        let waiting = false;
        for (let n = 0; n < 100; n++) {
          const { rows } = await probe.query(
            "select exists(select from pg_stat_activity where pid<>pg_backend_pid() and wait_event_type='Lock' and query ilike '%reserve_commit_creation%') waiting",
          );
          if (rows[0].waiting) {
            waiting = true;
            break;
          }
          await delay(20);
        }
        assert.ok(
          waiting,
          "booking reached the commercial fence while suspension was uncommitted",
        );
    };
    if(releaseCandidate)await boundDecision("suspend",a.target,duringSuspension);
    else await review(connections.review,"suspend",a.target,randomUUID(),proof("contended suspension"),duringSuspension);
    assert.equal((await competing).ok, false);
    await interrupted?.suspended("suspension");
    if (releaseCandidate) {
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_places where released_at is null",
        ),
        "2",
      );
      assert.equal(
        (await setup(applicants[0].owner, applicants[0].target, "activate"))
          .status,
        409,
      );
    }
    // Fault injection: hold the real Commercial book mutex past a dispatch's
    // deadline. Recovery of an existing receipt remains independent of the book.
    await probe.query("begin");
    await probe.query(
      "select pg_advisory_xact_lock(hashtextextended('veni_finance:'||$1::text,0))",
      [book],
    );
    const key = randomUUID(),
      unavailable = post(
        b,
        "desk_dispatch",
        {
          target: b.target,
          command_name: "commit_creation",
          operation_key: key,
          deadline_ms: Date.now() + 800,
          recovery: false,
        },
        { "X-Reserve-Installation": gateway },
      );
    assert.deepEqual(
      await b.call(b.first, "commit_creation", {
        ...originals[1].args,
        receipt_only: true,
      }),
      originals[1].result,
    );
    await delay(950);
    await probe.query("rollback");
    assert.equal((await unavailable).ok, false);
  } finally {
    await probe.end();
  }
  assert.equal(
    (
      await rpc(a.first.access, "creation_choices", {
        target: a.target,
        service: null,
        location: null,
        after_id: null,
      })
    ).ok,
    false,
  );
  assert.equal(
    sql(
      "select count(*) from reserve_internal.operator_booking_requests where tenant_id='" +
        uuid(a.target) +
        "' and request_key='" +
        uuid(delayed.request_key) +
        "'",
    ),
    "0",
  );
  assert.deepEqual(
    await a.call(a.first, "commit_creation", {
      ...originals[0].args,
      receipt_only: true,
    }),
    originals[0].result,
  );
  assert.equal(
    (await ok(await setup(b.owner, b.target, "status"))).phase,
    "open",
  );
  const other = await offer(b, 6);
  await ok(await commit(b, other, await permit(b, other)));
  if(releaseCandidate)await boundDecision("resume",a.target);
  else await officer("review", "resume", a.target);
  assert.equal(
    (await ok(await setup(a.owner, a.target, "status"))).phase,
    "open",
  );
  const restored = await offer(a, 9);
  await ok(await commit(a, restored, await permit(a, restored)));
  if (releaseCandidate) {
    const probe = await connectLocal({
      host: "127.0.0.1",
      port: Number(new URL(localProvider.origin).port) + 1,
      database: "postgres",
      user: "postgres",
      password: "postgres",
    });
    try {
      const { qualificationOrder } = await import("./release-ordering.mjs");
      const pass = await qualificationOrder({
        probe,
        canonical: canonicalLifecycle,
        book,
        business: a,
        offer,
        permit,
        commit,
        ok,
        rpc,
        proof,
        original: originals[0],
      });
      console.log("PASS", pass);
    } finally {
      await probe.end();
    }
  } else await officer("review", "revoke", a.target);
  await interrupted?.suspended("revocation");
  if (releaseCandidate)
    assert.equal(
      sql(
        "select reason from reserve_internal.workspace_places where tenant='" +
          uuid(a.target) +
          "'",
      ),
      "revoke",
    );
  assert.equal(
    (await ok(await setup(a.owner, a.target, "status"))).phase,
    "revoked",
  );
  if (releaseCandidate) {
    const results = await Promise.all(
      applicants.map((p) => setup(p.owner, p.target, "activate")),
    );
    assert.equal(results.filter((r) => r.ok).length, 1);
    const winner = applicants[results.findIndex((r) => r.ok)],
      waiting = applicants[results.findIndex((r) => !r.ok)];
    assert.equal(
      (await setup(waiting.owner, waiting.target, "activate")).status,
      409,
    );
    await ok(await setup(winner.owner, winner.target, "withdraw"));
    assert.equal(
      sql(
        "select reason from reserve_internal.workspace_places where tenant='" +
          uuid(winner.target) +
          "'",
      ),
      "withdraw",
    );
    assert.equal((await setup(winner.owner, winner.target, "open")).ok, false);
    await ok(await setup(waiting.owner, waiting.target, "activate"));
    assert.equal(
      (await setup(winner.owner, winner.target, "return")).status,
      409,
    );
    const originalStart = sql(
      "select activated_at from reserve_internal.workspace_places where tenant='" +
        uuid(winner.target) +
        "'",
    );
    await ok(await setup(waiting.owner, waiting.target, "withdraw"));
    await ok(await setup(winner.owner, winner.target, "return"));
    assert.equal(
      sql(
        "select activated_at from reserve_internal.workspace_places where tenant='" +
          uuid(winner.target) +
          "'",
      ),
      originalStart,
    );
    await ok(await setup(winner.owner, winner.target, "withdraw"));
    const priorGrant = uuid(
      sql(
        "select grant_id from reserve_internal.workspace_places where tenant='" +
          uuid(winner.target) +
          "'",
      ),
    );
    const terminal=await consoleDecision(winner.target,priorGrant,"revoke");
    assert.equal(
      (await ok(await setup(winner.owner, winner.target, "status"))).phase,
      "revoked",
    );
    assert.equal(
      (await setup(winner.owner, winner.target, "return")).ok,
      false,
    );
    assert.equal(
      (await ok(await setup(winner.owner, winner.target, "resubmit"))).phase,
      "review",
    );
    await officer("review", "approve", winner.target);
    const nextGrant = await officer("consume", "consume", winner.target);
    assert.notEqual(nextGrant, priorGrant);
    const legacy={application:winner.target,action:"revoke",reference:terminal.reference,digest:proof(JSON.stringify(terminal))};
    const recorded={...terminal,digest:legacy.digest};
    const attempt=e=>officerOperation(sessions.review,e);
    assert.equal(await attempt(legacy),priorGrant);
    assert.equal(await attempt(recorded),priorGrant);
    await assert.rejects(attempt({...legacy,digest:proof("changed")}));
    await assert.rejects(attempt({...legacy,action:"suspend",reference:randomUUID()}),{code:"PT409"});
    await assert.rejects(attempt({...recorded,action:"suspend",reference:randomUUID()}),{code:"PT409"});
    await assert.rejects(attempt({...recorded,grant:nextGrant}));
    platform("delete from veni_entitlement.authority where principal='m629_review' and duty='manage'");
    try {
      await assert.rejects(attempt(legacy),{code:"42501"});
      await assert.rejects(attempt({...recorded,grant:nextGrant,action:"suspend",revision:0,reference:randomUUID()}),{code:"42501"});
    } finally {
      platform("insert into veni_entitlement.authority values('"+uuid(book)+"','m629_review','manage')");
    }
    assert.equal(platform("select count(*) from veni_entitlement.lifecycle where grant_id='"+uuid(nextGrant)+"'"),"0");
    console.log("PASS bound and legacy receipt lookup, stale revision, unrecorded legacy, evidence mismatch and removed duty. Zero replacement events.");
    assert.equal(
      sql(
        "select count(*) from reserve_internal.workspace_places where tenant='" +
          uuid(winner.target) +
          "' and released_at is null",
      ),
      "0",
    );
    console.log(
      "PASS terminal withdrawal while closed requires independently reviewed replacement.",
    );
    const returned = await ok(await setup(a.owner, a.target, "resubmit"));
    assert.equal(returned.phase, "review");
    assert.equal((await setup(a.owner, a.target, "open")).ok, false);
    await officer("review", "approve", a.target);
    await officer("consume", "consume", a.target);
    const { seats } = await ok(await setup(a.owner, a.target, "status"));
    await ok(
      await setup(a.owner, a.target, "open", {
        first_seat: seats[0].id,
        second_seat: seats[1].id,
      }),
    );
    assert.equal(
      sql(
        "select count(distinct grant_id) from reserve_internal.workspace_places where tenant='" +
          uuid(a.target) +
          "'",
      ),
      "2",
    );
    assert.equal(
      (await ok(await setup(a.owner, a.target, "status"))).trial_expires_at,
      a.originalDeadline,
    );
    assert.equal(
      sql(
        "select count(distinct expires_at) from reserve_internal.workspace_places where tenant='" +
          uuid(a.target) +
          "'",
      ),
      "1",
    );
    const currentDay = await a.call(a.first, "creation_day", {
      ...a.ids,
      on_date: a.date,
    });
    const staleIntent = await offer(
      { ...a, day: currentDay },
      currentDay.starts.length - 1,
    );
    const stalePermit = await permit(a, staleIntent);
    const replacement = uuid(
      platform(
        "select grant_id from reserve_internal.workspace_places where released_at is null and tenant='" +
          uuid(a.target) +
          "'",
      ),
    );
    const management = await connectLocal({
      connectionString: canonicalLifecycle,
    });
    try {
      const change = await management.query(
        "select veni_entitlement.change_state($1,$2,0,'revoke',$3,$4,$5) revision",
        [
          book,
          replacement,
          randomUUID(),
          "Synthetic terminal withdrawal before dispatch commitment",
          proof("terminal first"),
        ],
      );
      assert.equal(change.rows[0].revision, 1);
      assert.equal((await commit(a, staleIntent, stalePermit)).ok, false);
      assert.equal(
        sql(
          "select count(*) from reserve_internal.operator_booking_requests where tenant_id='" +
            uuid(a.target) +
            "' and request_key='" +
            uuid(staleIntent.request_key) +
            "'",
        ),
        "0",
      );
      assert.deepEqual(
        await a.call(a.first, "commit_creation", {
          ...originals[0].args,
          receipt_only: true,
        }),
        originals[0].result,
      );
    } finally {
      await management.end();
    }
    console.log(
      "PASS canonical terminal withdrawal committed first, invalidated the outstanding permit and preserved the original receipt.",
    );
    console.log(
      "PASS terminally revoked grant stays closed; independently approved replacement competes with the original trial clock.",
    );
    console.log(
      "PASS suspension retains a place, terminal closure releases it, concurrent last-place activation admits one, withdrawal permits the waiting business.",
    );
  }
  // A second setup tenant owned by the same person cannot borrow the first grant.
  const { tenant_id: extra } = await a.call(a.owner, "bootstrap_setup_tenant", {
    request_key: randomUUID(),
  });
  const organisations = (await ok(await setup(a.owner, extra, "status")))
    .accounts;
  assert.equal(organisations.length, 1);
  const foreign = (await ok(await setup(b.owner, b.target, "status")))
    .accounts[0];
  assert.equal(
    (
      await setup(a.owner, extra, "apply", {
        label: "Synthetic second business",
        account_id: foreign.id,
      })
    ).ok,
    false,
  );
  assert.equal(
    (
      await ok(
        await setup(a.owner, extra, "apply", {
          label: "Synthetic second business",
          account_id: organisations[0].id,
        }),
      )
    ).phase,
    "verification",
  );
  const originalEnvironment = await officer("verify", "verify", extra);
  assert.equal((await setup(a.owner, extra, "activate")).ok, false);
  await officer("review", "decline", extra);
  assert.equal(
    (await ok(await setup(a.owner, extra, "resubmit"))).phase,
    "review",
  );
  assert.equal(
    await officer("verify", "verify", extra),
    originalEnvironment,
    "Verifier recovered the existing association",
  );
  if (releaseCandidate) {
    await officer("review", "approve", extra);
    const grant = await officer("consume", "consume", extra);
    assert.equal(
      (await ok(await setup(a.owner, extra, "withdraw"))).phase,
      "paused_setup",
    );
    await lifecycleChange(grant, "revoke", 0);
    assert.equal(
      (await ok(await setup(a.owner, extra, "status"))).phase,
      "revoked",
    );
    assert.equal((await setup(a.owner, extra, "return")).ok, false);
    assert.equal(
      (await ok(await setup(a.owner, extra, "resubmit"))).phase,
      "review",
    );
    await officer("review", "approve", extra);
    await officer("consume", "consume", extra);
    const paused = await ok(await setup(a.owner, extra, "withdraw"));
    assert.equal(paused.phase, "paused_setup");
    assert.equal(paused.trial_expires_at, null);
    console.log(
      "PASS revoked pre-activation withdrawal and independent replacement without starting a trial.",
    );
  }
  const former = { ...b, first: b.second };
  const prepared = await offer(former, 10),
    reserved = await permit(former, prepared);
  const { seats } = await ok(await setup(b.owner, b.target, "status"));
  const leaving = seats.find((s) => s.label === b.second.credentials.email);
  await b.manage(
    "practice_team",
    b.team("withdraw-member", {
      member: leaving.id,
      request_key: randomUUID(),
    }),
  );
  assert.equal((await commit(former, prepared, reserved)).ok, false);
  assert.equal(
    (
      await rpc(former.first.access, "creation_choices", {
        target: b.target,
        service: null,
        location: null,
        after_id: null,
      })
    ).ok,
    false,
  );
  console.log(
    "PASS withdrawal of a reception membership fences its issued permit and prevents operational reads.",
  );
  if (releaseCandidate) {
    assert.equal(
      platform(
        "select count(*) from reserve_internal.workspace_events e where e.action in ('verify','reject','approve','decline','consume','suspend','resume','revoke') and (e.officer_person is null or e.officer_duty is null)",
      ),
      "0",
    );
    platform(
      "delete from reserve_internal.workspace_reviewers where principal='m629_consume'",
    );
    const previous = attestations.find((at) => at.action === "consume");
    await assert.rejects(
      officerOperation(sessions.consume, {
        application: previous.application,
        action: "consume",
        reference: previous.reference,
        digest: proof(JSON.stringify(previous)),
      }),
      { code: "42501" },
    );
    console.log(
      "PASS named TLS officers, restricted SQL, independent approvals, original evidence recovery and live appointment withdrawal.",
    );
  }
  if (measureExpiry) {
    const until = Number(
      platform(
        "select ceil(extract(epoch from upper(validity))*1000)::bigint from veni_entitlement.policy where id='" +
          policy +
          "'",
      ),
    );
    while (Date.now() < until + 50)
      await delay(Math.min(10000, until + 50 - Date.now()));
    if (releaseCandidate) {
      assert.equal(
        (await ok(await setup(a.owner, extra, "status"))).phase,
        "offer_unavailable",
      );
      assert.equal((await setup(a.owner, extra, "return")).ok, false);
      assert.equal((await setup(a.owner, extra, "activate")).ok, false);
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_places where tenant='" +
            uuid(extra) +
            "'",
        ),
        "0",
      );
      platform("select reserve_internal.reconcile_expired_places()");
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_places where released_at is null",
        ),
        "0",
      );
      assert.equal(
        sql(
          "select count(*) from reserve_internal.workspace_places where reason='expiry'",
        ),
        "1",
      );
    }
    const expired = (await ok(await setup(b.owner, b.target, "status"))).phase;
    assert.equal(expired, "offer_unavailable");
    await interrupted?.expired("expiry");
    await assert.rejects(
      review(
        connections.review,
        "approve",
        extra,
        randomUUID(),
        proof("expired"),
      ),
    );
    assert.equal(
      (
        await rpc(b.first.access, "creation_choices", {
          target: b.target,
          service: null,
          location: null,
          after_id: null,
        })
      ).ok,
      false,
    );
    assert.deepEqual(
      await b.call(b.first, "commit_creation", {
        ...originals[1].args,
        receipt_only: true,
      }),
      originals[1].result,
    );
    console.log(
      "PASS real policy expiry denies new work and retains the authorised original receipt.",
    );
  }
  const self = appointed.verify;
  self.access = await authorize(client, await signIn(self));
  const selfDraft = await ok(
    await rpc(self.access, "bootstrap_setup_tenant", {
      request_key: randomUUID(),
    }),
  );
  await ok(
    await setup(self, selfDraft.tenant_id, "apply", {
      label: "Synthetic conflict-of-interest case",
    }),
  );
  await assert.rejects(
    review(
      connections.verify,
      "verify",
      selfDraft.tenant_id,
      randomUUID(),
      proof("self mandate"),
    ),
  );
  if(releaseCandidate){
    platform("delete from reserve_internal.workspace_reviewers where principal='m629_review'");
    const prior=management[0];
    await assert.rejects(officerOperation(sessions.review,{...prior,digest:proof(JSON.stringify(prior))}),{code:"42501"});
  }
  const events = JSON.parse(
    platform(
      "select jsonb_agg(jsonb_build_object('business',tenant_id,'action',action,'actor',actor,'key',evidence,'proof',proof"+(releaseCandidate?",'officer',officer_person,'duty',officer_duty,'result',result":"")+") order by sequence) from reserve_internal.workspace_events",
    ),
  );
  if(releaseCandidate){
    const proofs=[...attestations,...management];
    const ledger=events.filter(e=>e.officer);
    assert.equal(proofs.length,ledger.length);
    assert.equal(new Set(proofs.map(x=>x.reference)).size,ledger.length);
    for(const x of proofs) {
      const [event]=ledger.filter(e=>e.key===x.reference && e.business===x.application && e.action===x.action && e.proof===proof(JSON.stringify(x)));
      assert.ok(event,"Every officer proof must match its event");
      assert.equal(event.officer,x.officer??appointed.review.id);
      assert.equal(event.duty,x.duty??"review");
      if(x.grant)assert.equal(event.result,x.grant);
    }
    console.log("PASS all officer proofs matched",ledger.length,"including management",management.length);
  }
  writeFileSync(
    ".tmp/m629-evidence.json",
    JSON.stringify(
      {
        decision: "VR-M629-SYNTH-001",
        ...(releaseCandidate
          ? {
              proposedOffer: "VR-M630-OFFER-001",
              humanAcceptance: "unperformed",
            }
          : {}),
        pilot: policy,
        book,
        supplier,
        platform: [
          "Register one local OAuth client",
          "Approve the client",
          "Create synthetic supplier",
          "Open synthetic finance book",
          "Register one shared gateway verifier",
          "Register Reserve workspace capability",
          "Approve finite synthetic policy",
          "Configure two platform places",
          ...(releaseCandidate
            ? [
                "Enable the synthetic trial offer",
                "Configure test CA and named officer TLS",
                "Provision independent canonical lifecycle test authority",
                "Provision separate canonical reviewer and consumer for ambiguity qualification",
              ]
            : []),
          ...Object.keys(roles).flatMap((d) => [
            "Register synthetic " + d + " Account",
            "Provision individual " + d + " login",
            "Appoint " + d + " duty",
          ]),
          "Grant book review, management and consumption to separate principals",
        ],
        officers: Object.fromEntries(
          Object.entries(appointed).map(([d, o]) => [d, o.id]),
        ),
        attestations,
        management,
        events,
        measured: practices.map((p) => ({
          tenant: p.target,
          owner: p.owner.id,
          technicalProvisioning: p.inspections.filter(
            (item) => item.kind === "technical",
          ).length,
          privilegedActions: p.inspections,
          applicationActions: events
            .filter((e) => e.business === p.target)
            .map((e) => e.action),
          originalDeadline: p.originalDeadline,
          receipt: originals[practices.indexOf(p)].result.appointment_id,
        })),
        instrumentation: [
          "Read-only database assertions",
          ...(releaseCandidate
            ? [
                "Issue and revoke an independent overlapping grant after the measured journeys",
                "Post-insert latch for an admitted writer",
                "Concurrent application for one remaining place",
                "Expired-place reconciliation",
                "Withdraw the synthetic consumer appointment",
              ]
            : []),
          "Hold and release the Commercial book mutex",
          "Observe a writer waiting on uncommitted suspension",
        ],
      },
      null,
      2,
    ),
  );
  assert.equal(sql("select count(*) from veni_orders.purchase"), "0");
  assert.equal(sql("select count(*) from veni_finance.entry"), "0");
  console.log(
    "PASS two independently verified organisations, durable drafts, customer registration, new bookings, recovery, independent review, rejection, withdrawal, scoped suspension and revocation. No payments or finance entries.",
  );
}
try {
  if (human) {
    const { walkThrough } = await import("./walkthrough.mjs");
    await walkThrough(journeyBrowser);
  } else {
    await qualify();
  }
} finally {
  if (sessions) await Promise.all(Object.values(sessions).map((c) => c.end()));
  await journeyBrowser?.close();
}
