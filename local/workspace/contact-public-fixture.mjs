import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { sql } from "../practitioner-schedules/fixture.mjs";
import { install, keyFile } from "../published-catalogue/fixture.mjs";
import { installFormReader } from "../published-catalogue/form-fixture.mjs";
import {
  installCommit,
  provisionCommitCredential,
} from "../published-catalogue/commit-fixture.mjs";

const signature = "text,uuid,uuid,uuid,uuid,boolean";
const commands = [
  `reserve_sample.proposal_admission(${signature})`,
  "reserve_sample.prepare_booking(text,uuid,uuid,text,jsonb)",
  "reserve_sample.commit_booking(text,uuid,uuid,text,jsonb,jsonb)",
  "reserve_sample.recover_booking(text,uuid,text)",
];
const routine = (name) => `to_regprocedure('${name}')`;
const role = (name) => `to_regrole('${name}')`;

// Each installer owns a group of objects. Replaying its DDL over a partial
// group can change grants or destroy evidence about how the fixture failed.
function ensureGroup(label, objects, installGroup) {
  const inspect = () =>
    JSON.parse(
      sql(
        `select json_build_array(${objects.map((item) => item + " is not null").join(",")})`,
      ),
    );
  let installed = inspect();
  if (installed.every((present) => !present)) {
    installGroup();
    installed = inspect();
  }
  const missing = objects.filter((_, i) => !installed[i]);
  assert.equal(
    missing.length,
    0,
    `Incomplete ${label} fixture; missing ${missing.join(", ")}`,
  );
}

export function ensurePublicBookingFixture(stack) {
  ensureGroup(
    "catalogue",
    [
      "to_regnamespace('reserve_sample')",
      "to_regclass('reserve_sample.publication')",
      role("reserve_sample_catalogue_reader"),
      role("reserve_sample_day_transport"),
      routine(`public.reserve_sample_catalogue(${signature})`),
      routine(`reserve_sample.catalogue(${signature})`),
      routine(`reserve_sample.available_day(${signature},date)`),
    ],
    install,
  );
  assert.ok(
    existsSync(keyFile) && existsSync(join(stack, "day-reader-key")),
    "Installed catalogue fixture is missing its local catalogue or day-reader key",
  );

  ensureGroup(
    "form reader",
    [
      routine(`reserve_sample.form_context(${signature})`),
      ...[
        "booking_form_items",
        "booking_form_revisions",
        "booking_form_settings",
      ].map(
        (table) =>
          `(select oid from pg_policy where polrelid='reserve_internal.${table}'::regclass and polname='sample_form_read')`,
      ),
    ],
    installFormReader,
  );
  ensureGroup(
    "public commit",
    [
      role("reserve_sample_commit_executor"),
      role("reserve_sample_commit_transport"),
      "to_regclass('reserve_sample.booking_seal')",
      ...commands.map(routine),
    ],
    installCommit,
  );

  // Never issue a credential for an unexpected or elevated transport role.
  assert.equal(
    sql(`select count(*)=2 from pg_roles r
    where rolname in ('reserve_sample_commit_executor','reserve_sample_commit_transport')
      and rolcanlogin=(rolname='reserve_sample_commit_transport')
      and not (rolsuper or rolcreaterole or rolcreatedb or rolreplication or rolbypassrls or rolinherit)
      and not exists(select from pg_auth_members where member=r.oid)`),
    "t",
    "Unexpected public commit roles",
  );
  assert.equal(
    sql(`select bool_and(proowner='reserve_sample_commit_executor'::regrole
    and prosecdef and has_function_privilege('reserve_sample_commit_transport',oid,'EXECUTE')=(to_regrole('reserve_sample_guest_delivery') is null or proname='proposal_admission'))
    from pg_proc where oid in (${commands.map(routine).join(",")})`),
    "t",
    "Unexpected public booking function owners or grants",
  );

  if (!existsSync(join(stack, "commit-transport-key")))
    provisionCommitCredential(true);
}
