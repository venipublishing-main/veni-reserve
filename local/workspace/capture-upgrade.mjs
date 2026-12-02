import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import console from "node:console";
import process from "node:process";
import {
  withEngine,
  fixedCommitClock,
  at,
} from "../practitioner-schedules/engine-fixture.mjs";
import { sql, rpc, ok } from "../practitioner-schedules/fixture.mjs";
import { relations, snapshot } from "../published-catalogue/form-upgrade.mjs";
import { authority } from "./staff-link-upgrade-catalog.mjs";

export function policyFixture(f, practitioner) {
  const { target, customer, service, location } = f,
    item = randomUUID();
  sql(`begin isolation level serializable;
    insert into reserve_internal.customer_profiles(tenant_id,customer_id,given_name,surname) values('${target}','${customer}','Ari','Example');
    insert into reserve_internal.booking_form_settings values('${target}',false,'email');
    insert into reserve_internal.booking_form_items(tenant_id,id,family,customer_visible) values('${target}','${item}','policy',true);
    insert into reserve_internal.booking_form_revisions(tenant_id,item_id,revision,family,service_id,kind,wording,required)
    values('${target}','${item}',1,'policy','${service}','booking_terms','Synthetic booking terms',true);
    update reserve_internal.booking_form_items set published_revision=1 where tenant_id='${target}' and id='${item}';commit`);
  const scope = { target, customer, service, location };
  const query = (n, args) => rpc(f.token, n, args).then(ok);
  return {
    scope,
    async offer(day) {
      const form = await query("creation_requirements", scope),
        capture = {
          version: form.version,
          channel: "telephone",
          destination: "ari@example.invalid",
          responses: [{ key: "item_" + item + "_1", value: true }],
        };
      const args = { ...scope, practitioner, start_ms: at(day), capture };
      const { review } = await query("review_booking", args);
      return {
        ...args,
        review,
        request_key: randomUUID(),
        receipt_only: false,
      };
    },
  };
}
async function upgrade() {
  await withEngine((f) =>
    fixedCommitClock(async () => {
      const book = policyFixture(f, await f.add());
      sql(
        `begin isolation level serializable;insert into reserve_internal.assisted_capture_policy values('${f.target}','booking_terms','telephone');commit`,
      );
      const saved = await book.offer(2),
        prior = await ok(await rpc(f.token, "commit_assisted_creation", saved)),
        outstanding = await book.offer(3);
      const changed = [
        "assisted_capture_policy",
        "booking_consent_evidence",
      ].map((t) => "reserve_internal." + t);
      const tables = relations().filter((t) => !changed.includes(t)),
        before = snapshot(tables),
        acl = authority();
      const legacy = () =>
        changed.map((t) =>
          sql(
            `select md5(coalesce(string_agg((to_jsonb(r)-'approval_revision')::text,',' order by (to_jsonb(r)-'approval_revision')::text),'')) from ${t} r`,
          ),
        );
      const evidence = legacy();
      execFileSync(
        process.execPath,
        [
          "local/workspace/install-agenda.mjs",
          process.argv[2],
          "20261202140000_reserve_assisted_capture_management.sql",
        ],
        { stdio: "inherit" },
      );
      assert.equal(snapshot(tables), before);
      assert.deepEqual(legacy(), evidence);
      for (const t of changed)
        assert.equal(sql("select count(approval_revision) from " + t), "0");
      assert.equal(
        sql("select count(*) from reserve_internal.capture_policy_changes"),
        "0",
      );
      const after = authority();
      const allowed = {
        functions:
          /^(public\.reserve_capture_|reserve_internal\.(can_manage_capture|capture_|bind_capture_revision|creation_requirements)\()/,
        execute: /\|(reserve_capture_manager|authenticated)\|EXECUTE\|f$/,
        schemas: /^reserve(_internal)?\|reserve_capture_manager\|USAGE\|f$/,
        memberships:
          /^reserve_capture_manager\|postgres\|supabase_admin\|t\|f\|f$/,
        policies:
          /\|(capture_active_tenant|capture_change_read|capture_change_write|capture_registry_read|capture_registry_approve|capture_registry_withdraw|booking_capture_revision)\|/,
        grants:
          /^reserve_internal\.assisted_capture_policy\|reserve_capture_manager\|DELETE\|f$/,
        columns:
          /^(reserve\.tenants|reserve_internal\.(capture_policy_changes|assisted_capture_policy))\..*\|(reserve_capture_manager|reserve_booking_executor)\|(SELECT|INSERT)\|f$/,
      };
      for (const key of Object.keys(acl)) {
        const removed = acl[key].filter((v) => !after[key].includes(v)),
          added = after[key].filter((v) => !acl[key].includes(v));
        if (key === "functions") {
          assert.equal(removed.length, 1);
          assert.match(
            removed[0],
            /^reserve_internal\.creation_requirements\(.*\)\|reserve_booking_executor\|/,
          );
          assert.equal(added.length, 9);
          for (const row of added)
            assert.match(
              row,
              /^(public\.reserve_capture_(configuration|decision)|reserve_internal\.(can_manage_capture|capture_routes|capture_stamp|capture_configuration|capture_decision|bind_capture_revision|creation_requirements))\(/,
            );
        } else {
          assert.deepEqual(removed, []);
          for (const row of added) assert.match(row, allowed[key]);
          if (key === "execute")
            assert.deepEqual(
              added
                .filter((x) => x.includes("|authenticated|"))
                .map((x) => x.split("(")[0])
                .sort(),
              [
                "public.reserve_capture_configuration",
                "public.reserve_capture_decision",
                "reserve_internal.capture_configuration",
                "reserve_internal.capture_decision",
              ],
            );
        }
      }
      const cfg = await ok(
        await rpc(f.token, "capture_configuration", { target: f.target }),
      );
      assert.deepEqual(cfg.approved, ["booking_terms.telephone"]);
      assert.equal(cfg.revision, 0);
      assert.deepEqual(cfg.history, []);
      assert.deepEqual(
        await ok(
          await rpc(f.token, "commit_assisted_creation", {
            ...saved,
            capture: null,
            receipt_only: true,
          }),
        ),
        prior,
      );
      const stale = await rpc(f.token, "commit_assisted_creation", outstanding);
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).message, "offer_changed");
      console.log(
        "PASS populated v51 data and authority comparison, imported approval without invented provenance, v3 receipt and v50 offer retirement",
      );
    }),
  );
}
if (process.argv[1]?.endsWith("capture-upgrade.mjs")) await upgrade();
