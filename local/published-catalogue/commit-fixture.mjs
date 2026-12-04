import { futureMonday, takeTime } from "./proposal-acceptance.mjs";
import { dayReader } from "./day-reader.mjs";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { URL } from "node:url";
import process from "node:process";
import console from "node:console";
import { ok, rpc, sql } from "../practitioner-schedules/fixture.mjs";
import { relations, snapshot } from "./form-upgrade.mjs";
const file = "20261124091352_reserve_public_booking_actor.sql";
export async function upgradeActors(f, ids) {
  const reader = dayReader(process.argv[2]);
  let legacy;
  try {
    const q = {
      slug: "alder-clay",
      version: f.version,
      service: f.wheel,
      location: f.river,
      staff: f.mara,
      automatic: false,
    };
    const day = await reader.read({ q, date: futureMonday() });
    legacy = await takeTime(f, day.starts.at(-1));
  } finally {
    await reader.close();
  }
  const snapshotOne = sql(
    `select new_snapshot from reserve_internal.appointment_history where appointment_id='${legacy}' and revision=1`,
  );
  // Populate legacy private evidence with a synthetic operator-created Appointment.
  sql(`do $$declare a reserve_internal.booking_participants;begin
    select * into strict a from reserve_internal.booking_participants where tenant_id='${f.target}' limit 1;
    insert into reserve_internal.customer_profiles values(a.tenant_id,a.customer_id,'Legacy','Clay','legacy@example.invalid',null);
    insert into reserve_internal.booking_people_context values(a.tenant_id,a.appointment_id,a.customer_id,a.customer_id,null,'email','legacy@example.invalid','Legacy Clay','Legacy Clay');
    insert into reserve_internal.booking_answers(tenant_id,appointment_id,item_id,revision,answer,channel) values(a.tenant_id,a.appointment_id,'${ids.material}',1,'"clay"','customer_booking');
    insert into reserve_internal.booking_consent_evidence(tenant_id,appointment_id,item_id,revision,choice,channel) values(a.tenant_id,a.appointment_id,'${ids.terms}',1,true,'customer_booking');
  end$$`);
  const all = relations(),
    old = all.filter(
      (t) =>
        ![
          "reserve_internal.appointments",
          "reserve_internal.appointment_history",
        ].includes(t),
    );
  const before = snapshot(old);
  const actors = (after) =>
    sql(
      ["appointments", "appointment_history"]
        .map((rel, i) => {
          const row =
            "to_jsonb(t)" +
            (after
              ? "-'" + ["origin_principal_id", "actor_principal_id"][i] + "'"
              : "");
          return `select '${rel}',count(*),md5(string_agg((${row})::text,chr(10) order by (${row})::text)) from reserve_internal.${rel} t`;
        })
        .join(" union all ") + " order by 1",
    );
  const previous = actors(false);
  const stack = process.argv[2];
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
  assert.equal(snapshot(old), before);
  assert.equal(actors(true), previous);
  await ok(
    await rpc(f.token, "confirm_operator_appointment", {
      target: f.target,
      booking: legacy,
      expected: 1,
      request_key: randomUUID(),
      new_confirmation: "CONFIRMED",
    }),
  );
  assert.equal(
    sql(
      `select previous_snapshot from reserve_internal.appointment_history where appointment_id='${legacy}' and revision=2`,
    ),
    snapshotOne,
  );
  console.log(
    "M5.4 populated upgrade preserved every preexisting column in",
    all.length,
    "relations",
  );
}
export function installCommit() {
  const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
  sql(
    "set reserve.local_catalogue_fixture='reserve_m32_local';\n" +
      read("./commit.sql").replace(
        "-- VALIDATION_FUNCTIONS",
        () =>
          read(
            "../../integration/veni-publishing/supabase/migrations/20261202090000_reserve_assisted_booking.sql",
          )
            .split("-- BEGIN shared immutable answer validation")[1]
            .split("-- END shared immutable answer validation")[0]
            .replaceAll("reserve_internal.", "reserve_sample.") +
          read("./commit-validation.sql"),
      ),
  );
  connectAdmission();
  connectGuestIntake();
  provisionCommitCredential();
}

// The canonical ledger never references this disposable role.
export function connectAdmission() {
  if (
    sql(
      "select to_regprocedure('reserve_internal.booking_admission(uuid,uuid)') is not null and to_regrole('reserve_sample_commit_executor') is not null",
    ) === "t"
  )
    sql(
      "begin; grant reserve_admission_reader to postgres; grant execute on function reserve_internal.booking_admission(uuid,uuid) to reserve_sample_commit_executor; revoke reserve_admission_reader from postgres; commit",
    );
}

// Called with exclusive creation when the installed fixture has lost only its key.
export function provisionCommitCredential(exclusive = false) {
  const path = join(process.argv[2], "commit-transport-key");
  const password = randomBytes(32).toString("hex");
  writeFileSync(path, password, { mode: 0o600, flag: exclusive ? "wx" : "w" });
  try {
    sql(
      "alter role reserve_sample_commit_transport password '" + password + "'",
    );
  } catch (error) {
    unlinkSync(path);
    throw error;
  }
}

export function connectGuestIntake() {
  if (
    sql(
      "select to_regclass('reserve_internal.booking_requests') is not null and to_regrole('reserve_sample_commit_transport') is not null",
    ) !== "t"
  )
    return;
  if (
    sql("select to_regrole('reserve_sample_guest_delivery') is null") === "t"
  ) {
    sql(readFileSync(new URL("./guest.sql", import.meta.url), "utf8"));
    const password = randomBytes(32).toString("hex");
    sql("alter role reserve_sample_guest_delivery password '" + password + "'");
    writeFileSync(join(process.argv[2], "guest-delivery-key"), password, {
      mode: 0o600,
    });
  }
}
