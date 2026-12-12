import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { randomBytes, createHash } from "node:crypto";
import {
  sql,
  uuid,
  localProvider,
} from "../../practitioner-schedules/fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";

export function install(p, { enrolled = false, paused = false } = {}) {
  assert.ok(
    ["http://127.0.0.1:57121", "http://127.0.0.1:59421"].includes(
      localProvider.origin,
    ),
  );
  assert.equal(
    sql("select count(*) from supabase_migrations.schema_migrations"),
    "60",
  );
  if (!enrolled) enrollPractice(p);
  const file = join(process.argv[2], "synthetic-desk-credential");
  if (!existsSync(file))
    writeFileSync(file, randomBytes(32).toString("hex"), {
      flag: "wx",
      mode: 0o600,
    });
  const secret = readFileSync(file, "utf8");
  assert.match(secret, /^[a-f0-9]{64}$/);
  const verifier = createHash("sha256").update(secret).digest("hex");
  sql(
    "insert into reserve_internal.desk_gateway(verifier) values(decode('" +
      verifier +
      "','hex')) on conflict(singleton) do nothing",
  );
  assert.equal(
    sql("select encode(verifier,'hex') from reserve_internal.desk_gateway"),
    verifier,
  );
  const tenant = uuid(p.target);
  sql(
    "insert into reserve_internal.desk_installations(tenant) values('" +
      tenant +
      "')",
  );
  if (!paused)
    sql(
      "update reserve_internal.desk_installations set accepting=true where tenant='" +
        tenant +
        "'",
    );
  return { RESERVE_DESK_CREDENTIAL: secret };
}
