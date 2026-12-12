import assert from "node:assert/strict";
import { randomUUID, randomBytes, createHash } from "node:crypto";
import console from "node:console";
import process from "node:process";
import {setTimeout as delay} from "node:timers/promises";
import { URL } from "node:url";
import pg from "pg";
import { execFileSync } from "node:child_process";
import {
  approveClient,
  authorize,
  localProvider,
  newUser,
  ok,
  registerClient,
  request,
  rpc,
  signIn,
  sql,
  uuid,
} from "../../practitioner-schedules/fixture.mjs";
import { configurePractice } from "../practice-fixture.mjs";
import { review } from "./authority.mjs";

assert.equal(
  sql("select count(*) from supabase_migrations.schema_migrations"),
  "69",
);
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
function platform(statement) {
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
const window = measureExpiry ? "5 minutes" : "1 hour";
const policy = uuid(
  platform(
    "insert into veni_entitlement.policy(book,product,capability,version,basis,validity,proof,rule) values('" +
      book +
      "','reserve','workspace',1,'pilot',tstzrange(now(),now()+interval '" + window + "'),'" +
      proof("disposable") +
      "','synthetic_full_invoice_hold_on_any_adjustment_v1') returning id",
  ),
);
sql(
  "insert into reserve_internal.workspace_release(policy,max_open) values('" +
    policy +
    "',2)",
);
const roles = {
  verify: "veni_mandate_verifier",
  review: "veni_entitlement_reviewer",
  consume: "veni_entitlement_consumer",
};
const connections = {};
for (const [duty, group] of Object.entries(roles)) {
  const person = await newUser(),
    password = randomBytes(32).toString("hex"),
    principal = "m629_" + duty;
  sql(
    "create role " +
      principal +
      " login password '" +
      password +
      "';grant " +
      group +
      " to " +
      principal +
      ";insert into reserve_internal.workspace_reviewers values('" +
      principal +
      "','" +
      uuid(person.id) +
      "','" +
      duty +
      "')",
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
  action === "activate" ? rpc(u.access,"activate_private_workspace",{target:t,operation:fields2.operation??randomUUID()}) : rpc(u.access, "workspace_setup", {
    target: t,
    ...fields,
    action,
    operation: action === "status" ? null : randomUUID(),
    ...fields2,
  });
async function officer(duty, action, target) {
  const key = randomUUID(),
    evidence = proof(randomUUID());
  const receipt = await review(
    connections[duty],
    action,
    target,
    key,
    evidence,
  );
  assert.equal(
    await review(connections[duty], action, target, key, evidence),
    receipt,
  );
  await assert.rejects(
    review(connections[duty], action, target, key, proof("different")),
  );
  return receipt;
}
const journeyBrowser = process.argv.includes("--browser")
  ? await (await import("./browser.mjs")).startJourneyBrowser(client, gateway)
  : null;
try {
  const practices = [];
  for (const [i, name] of [
    "Synthetic Meridian Optics",
    "Synthetic Fern Music School",
  ].entries()) {
    const ui = await journeyBrowser?.signup();
    const practice = await configurePractice(2, {
      client,
      name,
      owner: ui?.owner,
      createOwnerDraft: ui?.createOwnerDraft,
      services: i
        ? ["Piano lesson", "Theory tutorial"]
        : ["Sight assessment", "Lens fitting"],
      async activateOwner(owner, target) {
        const initial = await ok(await setup(owner, target, "status"));
        assert.equal(initial.phase, "draft");
        assert.deepEqual(initial.accounts, []);
        if (ui) {
          await ui.page.getByLabel("Organisation name").fill(name);
          await ui.page
            .getByRole("button", { name: "Request organisation verification" })
            .click();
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
        await officer("consume", "consume", target);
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
        assert.equal(
          (await ok(await setup(owner, target, ui ? "status" : "activate")))
            .phase,
          "configuration",
        );
      },
      async openReception({ owner, target }) {
        const { seats } = await ok(await setup(owner, target, "status"));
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
    practices.push(practice);
  }
  const [a, b] = practices;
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
  const originals = await Promise.all(
    practices.map(async (p) => {
      const args = await offer(p, 0),
        token = await permit(p, args);
      const result = await ok(await commit(p, args, token));
      const recovered = await p.call(p.first, "commit_creation", {
        ...args,
        receipt_only: true,
      });
      assert.deepEqual(recovered, result);
      return { args, result };
    }),
  );
  async function lifecycle(p, command, body) {
    const input = {
      target: p.target,
      request_key: randomUUID(),
      receipt_only: false,
      ...body,
    };
    const key = await permit(p, input, command);
    const receipt = await ok(
      await post(p, command, input, { "X-Reserve-Permit": key }),
    );
    assert.deepEqual(
      await p.call(p.first, command, { ...input, receipt_only: true }),
      receipt,
    );
    return receipt;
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
      const another = await ok(await commit(p, input, await permit(p, input)));
      await lifecycle(p, "cancel_scheduled_appointment", {
        booking: another.appointment_id,
        expected: 1,
        reason: "OTHER",
      });
    }),
  );
  const delayed = await offer(a, 6),
    token = await permit(a, delayed);
  // Observe the real database lock before letting the officer commit. This is
  // test instrumentation only; neither the applicant nor the Worker holds it.
  const probe=new pg.Client({host:"127.0.0.1",port:Number(new URL(localProvider.origin).port)+1,database:"postgres",user:"postgres",password:"postgres",connectionTimeoutMillis:4000});
  await probe.connect();
  let competing;
  try {
    await review(connections.review,"suspend",a.target,randomUUID(),proof("contended suspension"),async()=>{
      competing=commit(a,delayed,token);
      let waiting=false;
      for(let n=0;n<100;n++){
        const {rows}=await probe.query("select exists(select from pg_stat_activity where pid<>pg_backend_pid() and wait_event_type='Lock' and query ilike '%reserve_commit_creation%') waiting");
        if(rows[0].waiting){waiting=true;break;}
        await delay(20);
      }
      assert.ok(waiting,"booking reached the commercial fence while suspension was uncommitted");
    });
    assert.equal((await competing).ok,false);
    // Fault injection: hold the real Commercial book mutex past a dispatch's
    // deadline. Recovery of an existing receipt remains independent of the book.
    await probe.query("begin");
    await probe.query("select pg_advisory_xact_lock(hashtextextended('veni_finance:'||$1::text,0))",[book]);
    const key=randomUUID(), unavailable=post(b,"desk_dispatch",{target:b.target,command_name:"commit_creation",operation_key:key,deadline_ms:Date.now()+800,recovery:false},{"X-Reserve-Installation":gateway});
    assert.deepEqual(await b.call(b.first,"commit_creation",{...originals[1].args,receipt_only:true}),originals[1].result);
    await delay(950);
    await probe.query("rollback");
    assert.equal((await unavailable).ok,false);
  } finally { await probe.end(); }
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
  await officer("review", "resume", a.target);
  assert.equal(
    (await ok(await setup(a.owner, a.target, "status"))).phase,
    "open",
  );
  await officer("review", "revoke", a.target);
  assert.equal(
    (await ok(await setup(a.owner, a.target, "status"))).phase,
    "revoked",
  );
  // A second setup tenant owned by the same person cannot borrow the first grant.
  const {tenant_id:extra}=await a.call(a.owner,"bootstrap_setup_tenant",{request_key:randomUUID()});
  const organisations=(await ok(await setup(a.owner,extra,"status"))).accounts;
  assert.equal(organisations.length,1);
  const foreign=(await ok(await setup(b.owner,b.target,"status"))).accounts[0];
  assert.equal((await setup(a.owner,extra,"apply",{label:"Synthetic second business",account_id:foreign.id})).ok,false);
  assert.equal((await ok(await setup(a.owner,extra,"apply",{label:"Synthetic second business",account_id:organisations[0].id}))).phase,"verification");
  await officer("verify","verify",extra);
  assert.equal((await setup(a.owner,extra,"activate")).ok,false);
  await officer("review","decline",extra);
  assert.equal((await ok(await setup(a.owner,extra,"resubmit"))).phase,"review");
  if(measureExpiry){
    const until=Number(platform("select ceil(extract(epoch from upper(validity))*1000)::bigint from veni_entitlement.policy where id='"+policy+"'"));
    while(Date.now()<until+50)await delay(Math.min(10000,until+50-Date.now()));
    const expired=(await ok(await setup(b.owner,b.target,"status"))).phase;
    assert.equal(expired,"offer_unavailable");
    await assert.rejects(review(connections.review,"approve",extra,randomUUID(),proof("expired")));
    assert.equal((await rpc(b.first.access,"creation_choices",{target:b.target,service:null,location:null,after_id:null})).ok,false);
    assert.deepEqual(await b.call(b.first,"commit_creation",{...originals[1].args,receipt_only:true}),originals[1].result);
    console.log("PASS real policy expiry denies new work and retains the authorised original receipt.");
  }
  assert.equal(sql("select count(*) from veni_orders.purchase"), "0");
  assert.equal(sql("select count(*) from veni_finance.entry"), "0");
  console.log(
    "PASS two independently verified organisations, durable drafts, customer registration, new bookings, recovery, independent review, rejection, withdrawal, scoped suspension and revocation. No payments or finance entries.",
  );
} finally {
  await journeyBrowser?.close();
}
