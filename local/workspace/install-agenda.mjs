import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import process from "node:process";

const stack = resolve(process.argv[2]);
const project = readFileSync(join(stack, "supabase/config.toml"), "utf8").match(
  /^project_id = "(.*)"$/m,
)?.[1];
assert.ok(["reserve_m32_local", "reserve_m61_local"].includes(project));
const versions = () =>
  execFileSync(
    "docker",
    [
      "exec",
      "supabase_db_" + project,
      "psql",
      "-XAtq",
      "-U",
      "postgres",
      "-c",
      "select version from supabase_migrations.schema_migrations order by version",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split(/\r?\n/);
const base = readFileSync(join(stack, "expected-versions"), "utf8")
  .trim()
  .split(/\r?\n/);
assert.equal(base.length, 30);
assert.equal(base.at(-1), "20261125035248");
const stages = [
  "20261125063000_reserve_today_agenda.sql",
  "20261125124957_reserve_staff_link_lifecycle.sql",
  "20261125130104_reserve_operational_calendar.sql",
  "20261125180459_reserve_require_staff_creation_key.sql",
  "20261126044556_reserve_staff_decision_lifecycle.sql",
  "20261126044836_reserve_appointment_detail.sql",
  "20261126053856_reserve_workspace_confirmation.sql",
  "20261126065152_reserve_workspace_check_in.sql",
  "20261126075021_reserve_workspace_start_service.sql",
  "20261126083319_reserve_workspace_complete_service.sql",
  "20261126091757_reserve_workspace_cancellation.sql",
  "20261126101047_reserve_workspace_no_show.sql",
  "20261127045452_reserve_workspace_rescheduling.sql",
  "20261127101022_reserve_practitioner_reassignment.sql",
  "20261127110650_reserve_reschedule_receipt_only.sql",
  "20261128035927_reserve_named_preview_snapshot.sql",
  "20261128073416_reserve_reviewed_operator_creation.sql",
  "20261128104000_reserve_customer_registration.sql",
  "20261128113500_reserve_customer_contact_management.sql",
  "20261202090000_reserve_assisted_booking.sql",
  "20261202140000_reserve_assisted_capture_management.sql",
  "20261202150858_reserve_booking_admission.sql",
  "20261204050717_reserve_guest_intake.sql",
  "20261204135308_reserve_reception_decisions.sql",
];
const stage = process.argv[3] ?? stages[0];
const index = stages.indexOf(stage);
assert.ok(index >= 0, "Unknown workspace migration");
const previous = [
  ...base,
  ...stages.slice(0, index).map((f) => f.split("_")[0]),
];
assert.deepEqual(versions(), previous);
const file = stages[index];
copyFileSync(
  join("integration/veni-publishing/supabase/migrations", file),
  join(stack, "supabase/migrations", file),
);
execFileSync(
  process.execPath,
  [
    "node_modules/supabase/dist/supabase.js",
    "migration",
    "up",
    "--local",
    "--workdir",
    stack,
  ],
  { stdio: "inherit" },
);
assert.deepEqual(versions(), [...previous, file.split("_")[0]]);
