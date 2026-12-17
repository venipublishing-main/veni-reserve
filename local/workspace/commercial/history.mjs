import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import console from "node:console";
import { configurePractice } from "../practice-fixture.mjs";
import { sql } from "../../practitioner-schedules/fixture.mjs";
const [stack, phase] = process.argv.slice(2),
  snapshot = join(stack, "m629-history.json");
assert.ok(["before", "after"].includes(phase));
const inventory = () =>
  sql(`select count(*),md5(string_agg(to_jsonb(a)::text,',' order by id)) from reserve_internal.appointments a;
 select count(*),md5(string_agg(to_jsonb(m)::text,',' order by id)) from reserve.memberships m;
 select count(*),md5(string_agg(id::text,',' order by id)) from auth.users;`);
if (phase === "before") {
  assert.equal(
    sql("select count(*) from supabase_migrations.schema_migrations"),
    "60",
  );
  const p = await configurePractice(),
    selection = { ...p.ids, start_ms: p.day.starts[0] };
  const { review } = await p.call(p.first, "creation_review", selection);
  const input = {
    ...selection,
    review,
    request_key: randomUUID(),
    receipt_only: false,
  };
  const receipt = await p.call(p.first, "commit_creation", input);
  writeFileSync(
    snapshot,
    JSON.stringify({
      input,
      receipt,
      access: p.first.access,
      inventory: inventory(),
    }),
    { flag: "wx", mode: 0o600 },
  );
} else {
  const { rpc, ok } = await import("../../practitioner-schedules/fixture.mjs");
  const old = JSON.parse(readFileSync(snapshot, "utf8"));
  assert.equal(inventory(), old.inventory);
  assert.deepEqual(
    await ok(
      await rpc(old.access, "commit_creation", {
        ...old.input,
        receipt_only: true,
      }),
    ),
    old.receipt,
  );
  if (process.argv.includes("--release-candidate")) {
    const t = old.input.target;
    assert.equal(
      sql("select reserve_internal.legacy_workspace('" + t + "')"),
      "t",
    );
    const config = readFileSync(join(stack, "supabase/config.toml"), "utf8");
    const project = config.match(
      /^project_id = "(reserve_m32_local|reserve_m629_local)"$/m,
    )?.[1];
    assert.ok(project);
    const guest = execFileSync(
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
      {
        encoding: "utf8",
        input:
          "begin; set local role reserve_guest_executor; select (reserve_internal.guest_issue('" +
          t +
          "',repeat('a',64),'legacy@example.invalid','INSTANT') is not null); rollback",
      },
    ).trim();
    assert.equal(
      guest,
      "t",
      "Historical business retains its private guest challenge authority",
    );
  }
  console.log(
    "PASS populated v60 identities, memberships, appointments and original-key receipt after upgrade",
  );
}
