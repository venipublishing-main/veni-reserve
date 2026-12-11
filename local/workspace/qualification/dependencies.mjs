// Isolate one rw edge at a time. A reads exactly one predicate. B reads a
// disposable witness and executes the real reviewed writer, then commits.
// A's attempted witness update supplies a known reverse edge (B -> A).
// A 40001 now demonstrates A -> B, even on logically disjoint records.
// This is a diagnostic, separate from the unmodified HTTP workload.
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import pg from "pg";
import console from "node:console";
import { configurePractice } from "../practice-fixture.mjs";
import { enrollPractice } from "../pilot-enrollment.mjs";
import { withdrawClient, uuid } from "../../practitioner-schedules/fixture.mjs";
import { localDb } from "./admission.mjs";

const p = await configurePractice();
enrollPractice(p);
const a = new pg.Client(localDb),
  b = new pg.Client(localDb);
await Promise.all([a.connect(), b.connect()]);
const witness = "reserve_internal.q_" + randomUUID().replaceAll("-", "");
const target = uuid(p.target),
  practitioner = uuid(p.staff[1]);
const claims = Buffer.from(p.second.access.split(".")[1], "base64url").toString(
  "utf8",
);
const t = p.day.starts[0];
const filters = {
  negative: "select 1",
  occupancy:
    "select id from reserve_internal.appointments where tenant_id='" +
    target +
    "' and staff_id='" +
    uuid(p.staff[0]) +
    "' and reserve_internal.consumes_capacity(status) and occupied && int8range(" +
    t +
    "," +
    (t + 1800000) +
    ",'[)')",
  receipt:
    "select * from reserve_internal.operator_booking_requests where tenant_id='" +
    target +
    "' and actor_user_id='" +
    uuid(p.first.id) +
    "' and request_key='" +
    randomUUID() +
    "'",
  membership:
    "select id from reserve.memberships where tenant_id='" +
    target +
    "' and user_id='" +
    uuid(p.first.id) +
    "'",
  gate:
    "select generation from reserve_internal.operator_booking_gates where tenant_id='" +
    target +
    "' for share",
  outbox:
    "select appointment_id from reserve_internal.appointment_outbox where tenant_id='" +
    target +
    "' and appointment_id='" +
    randomUUID() +
    "'",
  positive:
    "select * from reserve_internal.appointments where tenant_id='" +
    target +
    "'",
};
let day = 0;
try {
  await a.query(
    "create table " +
      witness +
      " (v integer);insert into " +
      witness +
      " values(0);revoke all on " +
      witness +
      " from public,anon,authenticated,service_role",
  );
  for (const mode of ["default", "prefer_index"]) {
    for (const [name, predicate] of Object.entries(filters)) {
      const start = t + day++ * 86400000;
      const key = randomUUID();
      const { review } = await p.call(p.second, "creation_review", {
        ...p.ids,
        practitioner,
        start_ms: start,
      });
      await a.query("begin isolation level serializable");
      if (mode === "prefer_index")
        await a.query("set local enable_seqscan=off");
      const result = await a.query(
        "explain(analyze,buffers,format json) " + predicate,
      );
      const plan = result.rows[0]["QUERY PLAN"][0].Plan;
      const locks = await b.query(
        "select relname,relkind,locktype,page from pg_locks l join pg_class c on c.oid=l.relation where pid=$1 and mode='SIReadLock'",
        [a.processID],
      );
      await b.query(
        "begin isolation level serializable;select v from " +
          witness +
          ";set local role authenticated",
      );
      await b.query("select set_config('request.jwt.claims',$1,true)", [
        claims,
      ]);
      const written = await b.query(
        "select public.reserve_commit_creation($1,$2,$3,$4,$5,$6,$7,$8,false) receipt",
        [
          target,
          p.service,
          p.location,
          start,
          practitioner,
          p.customers[0],
          key,
          review,
        ],
      );
      uuid(written.rows[0].receipt.appointment_id);
      await b.query("commit");
      let conflict = false;
      try {
        await a.query("update " + witness + " set v=1");
      } catch (e) {
        if (e.code !== "40001") throw e;
        conflict = true;
      }
      await a.query("rollback");
      console.log(
        "Dependency",
        JSON.stringify({
          mode,
          name,
          conflict,
          plan: plan["Node Type"],
          index: plan["Index Name"] ?? plan.Plans?.[0]?.["Index Name"],
          hits: plan["Shared Hit Blocks"],
          reads: plan["Shared Read Blocks"],
          locks: locks.rows,
        }),
      );
      if (name === "negative") assert.equal(conflict, false);
      if (name === "positive") assert.equal(conflict, true);
    }
  }
} finally {
  await b.query("rollback");
  await a.query("rollback");
  await a.query("drop table if exists " + witness);
  await Promise.all([a.end(), b.end()]);
  withdrawClient(p.client);
}
