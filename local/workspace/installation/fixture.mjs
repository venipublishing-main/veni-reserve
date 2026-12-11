import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import {
  sql,
  uuid,
  localProvider,
} from "../../practitioner-schedules/fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";

export function install(p) {
  assert.ok(
    ["http://127.0.0.1:57121", "http://127.0.0.1:59421"].includes(
      localProvider.origin,
    ),
  );
  assert.equal(
    sql("select count(*) from supabase_migrations.schema_migrations"),
    "60",
  );
  enrollPractice(p);
  const secret = randomBytes(32).toString("hex");
  const verifier = createHash("sha256").update(secret).digest("hex");
  sql(
    "insert into reserve_internal.desk_installations(tenant,verifier,accepting) values('" +
      uuid(p.target) +
      "',decode('" +
      verifier +
      "','hex'),true)",
  );
  return { RESERVE_DESK_TENANT: p.target, RESERVE_DESK_CREDENTIAL: secret };
}
