// Two independently authorized receptionists act once a minute for 25 minutes.
// Run only against the named disposable qualification stacks. Stop on an unconfirmed outcome.
import process from "node:process";
import { enrollPractice } from "./pilot-enrollment.mjs";
import console from "node:console";
import { performance } from "node:perf_hooks";
import { configurePractice } from "./practice-fixture.mjs";
import {
  rpc,
  sql,
  uuid,
  localProvider,
  signIn,
  authorize,
} from "../practitioner-schedules/fixture.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import assert from "node:assert/strict";
assert.ok(
  [
    "http://127.0.0.1:56621",
    "http://127.0.0.1:56821",
    "http://127.0.0.1:57021",
    "http://127.0.0.1:57121",
  ].includes(localProvider.origin),
);
const practice = await configurePractice();
if (process.argv.includes("--pilot")) enrollPractice(practice);
const samples = [],
  committed = new Set(),
  failures = {},
  begin = Date.now(),
  end = begin + 25 * 60000;
let wave = 0,
  uncertain = false,
  renewals = 0,
  receipts = 0,
  writeRetries = 0;
const lifetime = new WeakMap();
for (const account of [practice.first, practice.second, practice.owner])
  lifetime.set(account, Date.now());
const successfulCalls = {};
async function renew(account) {
  account.access = await authorize(practice.client, await signIn(account));
  lifetime.set(account, Date.now());
  renewals++;
}

async function measureRpc(account, op, args) {
  const label = args.receipt_only ? op + ".receipt" : op;
  const start = performance.now();
  let status = 0,
    code;
  try {
    const res = await rpc(account.access, op, args);
    status = res.status;
    const data = await res.json();
    code = ["40001", "40P01", "57014", "PT503", "PT409", "42501"].includes(
      data.code,
    )
      ? data.code
      : undefined;
    if (res.ok) successfulCalls[label] = (successfulCalls[label] ?? 0) + 1;
    if (!res.ok)
      failures[label + "/" + (code ?? status)] =
        (failures[label + "/" + (code ?? status)] ?? 0) + 1;
    return { ok: res.ok, data, code, status };
  } catch {
    failures[label + "/transport"] = (failures[label + "/transport"] ?? 0) + 1;
    return { ok: false, data: {}, status };
  } finally {
    samples.push({
      op: label,
      status,
      ms: Math.round(performance.now() - start),
    });
  }
}
async function desk(account, practitioner, transitions) {
  const tenant = practice.target,
    date = new Date(
      practice.day.starts[0] + (5 + Math.floor(wave / 4)) * 86400000,
    )
      .toISOString()
      .slice(0, 10);
  let context = await measureRpc(account, "workspace_context", {
    target: tenant,
  });
  if (context.status === 401) {
    await renew(account);
    context = await measureRpc(account, "workspace_context", {
      target: tenant,
    });
  }
  if (!context.ok)
    return { stage: "context", code: context.code ?? context.status };
  const selected = { ...practice.ids, practitioner };
  const day = await measureRpc(account, "creation_day", {
    ...selected,
    on_date: date,
  });
  if (!day.ok || !Number.isSafeInteger(day.data.starts?.[2 * (wave % 4)]))
    return {
      stage: "day",
      code: day.ok ? "insufficient_starts" : (day.code ?? day.status),
    };
  const selection = { ...selected, start_ms: day.data.starts[2 * (wave % 4)] };
  const review = await measureRpc(account, "creation_review", selection);
  if (!review.ok)
    return { stage: "review", code: review.code ?? review.status };
  const command = {
    ...selection,
    request_key: randomUUID(),
    review: review.data.review,
    receipt_only: false,
  };
  let result;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) writeRetries++;
    result = await measureRpc(account, "commit_creation", command);
    if (result.ok) break;
    const probe = await measureRpc(account, "commit_creation", {
      ...command,
      receipt_only: true,
    });
    if (probe.ok && probe.data.appointment_id) {
      result = probe;
      break;
    }
    if (!probe.ok || probe.data.recorded !== false) {
      uncertain = true;
      return { stage: "receipt", code: probe.code ?? probe.status };
    }
    if (
      !["40001", "40P01", "57014", "PT503"].includes(result.code) &&
      result.status !== 503
    )
      break;
  }
  if (!result.ok)
    return { stage: "commit", code: result.code ?? result.status };
  assert.ok(result.data.appointment_id);
  assert.ok(!committed.has(result.data.appointment_id));
  committed.add(result.data.appointment_id);
  const verify = await measureRpc(account, "commit_creation", {
    ...command,
    receipt_only: true,
  });
  if (!verify.ok) {
    uncertain = true;
    return { stage: "verify", code: verify.code ?? verify.status };
  }
  assert.deepEqual(verify.data, result.data);
  receipts++;
  let expected = 1;
  for (const op of transitions) {
    const decision = {
      target: tenant,
      booking: result.data.appointment_id,
      expected,
      request_key: randomUUID(),
      receipt_only: false,
      ...(op === "cancel_scheduled_appointment" ? { reason: "OTHER" } : {}),
    };
    const update = await measureRpc(account, op, decision);
    if (!update.ok) {
      const check = await measureRpc(account, op, {
        ...decision,
        receipt_only: true,
      });
      if (!check.ok) {
        uncertain = true;
        return { stage: op + ".receipt", code: check.code ?? check.status };
      }
      if (check.data.recorded === false)
        return { stage: op, code: update.code ?? update.status };
    }
    expected++;
  }
  return { stage: "complete", revision: expected };
}
while (Date.now() < end && !uncertain) {
  const started = Date.now();
  await Promise.all(
    [practice.first, practice.second, practice.owner]
      .filter((a) => Date.now() - lifetime.get(a) > 180000)
      .map(renew),
  );
  const outcomes = await Promise.all([
    desk(practice.first, practice.staff[0], [
      "confirm_pending_appointment",
      "check_in_appointment",
      "start_service_appointment",
      "complete_service_appointment",
    ]),
    desk(practice.second, practice.staff[1], ["cancel_scheduled_appointment"]),
  ]);
  if (wave % 3 === 0) {
    const current = await measureRpc(
      practice.owner,
      "practice_sources",
      practice.sources,
    );
    if (current.ok)
      await measureRpc(practice.owner, "practice_sources", {
        ...practice.sources,
        expected: current.data.revision,
        operation_id: randomUUID(),
        requirements: practice.requirements,
      });
  }
  wave++;
  console.log(
    JSON.stringify({
      wave,
      elapsedMs: Date.now() - begin,
      requests: samples.length,
      committed: committed.size,
      outcomes,
      uncertain,
    }),
  );
  if (!uncertain)
    await sleep(
      Math.min(
        Math.max(0, 60000 - (Date.now() - started)),
        Math.max(0, end - Date.now()),
      ),
    );
}
const persisted = Number(
  sql(
    "select count(*) from reserve_internal.appointments where tenant_id='" +
      uuid(practice.target) +
      "'",
  ),
);
assert.equal(persisted, committed.size);
assert.equal(
  receipts,
  persisted,
  "Every observed creation must have its own verified receipt",
);
const audit = JSON.parse(
  sql(`select jsonb_build_object(
    'historyGaps',count(*) filter(where a.revision<>(select count(distinct h.revision) from reserve_internal.appointment_history h where (h.tenant_id,h.appointment_id)=(a.tenant_id,a.id))),
    'outboxGaps',count(*) filter(where exists(select from generate_series(1,a.revision) n where not exists(select from reserve_internal.appointment_outbox o where (o.tenant_id,o.appointment_id,o.revision)=(a.tenant_id,a.id,n)))),
    'withoutOriginalKey',count(*) filter(where not exists(select from reserve_internal.operator_booking_requests r where (r.tenant_id,r.appointment_id)=(a.tenant_id,a.id))),
    'overlappingActive',count(*) filter(where reserve_internal.consumes_capacity(a.status) and exists(select from reserve_internal.appointments b
       where (b.tenant_id,b.staff_id)=(a.tenant_id,a.staff_id) and b.id<>a.id and b.occupied && a.occupied and reserve_internal.consumes_capacity(b.status))))
    from reserve_internal.appointments a where a.tenant_id='${uuid(practice.target)}'`),
);
const latency = Object.fromEntries(
  [...new Set(samples.map((s) => s.op))].map((op) => {
    const ms = samples.filter((s) => s.op === op).map((s) => s.ms),
      sorted = ms.slice(1).sort((a, b) => a - b),
      percentile = (p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
    return [
      op,
      {
        n: ms.length,
        cold: ms[0],
        p50: percentile(0.5),
        p95: percentile(0.95),
        max: Math.max(...ms),
      },
    ];
  }),
);
const statuses = sql(
  "select status,count(*) from reserve_internal.appointments where tenant_id='" +
    uuid(practice.target) +
    "' group by status order by status",
);
console.log(
  JSON.stringify({
    elapsedMs: Date.now() - begin,
    waves: wave,
    persisted,
    receipts,
    renewals,
    writeRetries,
    statuses,
    audit,
    successfulCalls,
    uncertain,
    failures,
    latency,
  }),
);

assert.deepEqual(Object.values(audit), [0, 0, 0, 0]);
assert.equal(uncertain, false, "Original-key reconciliation required");
