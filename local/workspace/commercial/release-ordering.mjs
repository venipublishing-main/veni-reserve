import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { connectLocal } from "./authority.mjs";

// Two real connections plus a test-only pause after the Appointment insert.
// Both writes enter through their installed authorities.
export async function qualificationOrder({
  probe,
  canonical,
  book,
  business,
  offer,
  permit,
  commit,
  ok,
  rpc,
  proof,
  original,
}) {
  const tenant = business.target;
  const {
    rows: [grant],
  } = await probe.query(
    "select grant_id from reserve_internal.workspace_places where tenant=$1 and released_at is null",
    [tenant],
  );
  const authority = await connectLocal({
    connectionString: canonical,
    application_name: "release-ordering-officer",
  });
  const revision = (
    await probe.query(
      "select coalesce(max(revision),0)::int n from veni_entitlement.lifecycle where grant_id=$1",
      [grant.grant_id],
    )
  ).rows[0].n;
  async function state(action, offset) {
    const expected = revision + offset;
    const result = await authority.query(
      "select veni_entitlement.change_state($1,$2,$3,$4,$5,$6,$7) revision",
      [
        book,
        grant.grant_id,
        expected,
        action,
        randomUUID(),
        "Disposable canonical ordering test",
        proof(action),
      ],
    );
    assert.equal(result.rows[0].revision, expected + 1);
  }
  async function untilBlocked(query, message) {
    for (let n = 0; n < 125; n++) {
      if ((await probe.query(query)).rows[0].waiting) return;
      await wait(10);
    }
    throw Error(message);
  }
  async function recorded(key) {
    return (
      await probe.query(
        "select count(*)::int as n from reserve_internal.operator_booking_requests where tenant_id=$1 and request_key=$2",
        [tenant, key],
      )
    ).rows[0].n;
  }
  const waitingWriter =
    "select exists(select from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid)) and query ilike '%reserve_commit_creation%') waiting";
  const blockedAuthority =
    "select exists(select from pg_stat_activity where application_name='release-ordering-officer' and cardinality(pg_blocking_pids(pid))>0) waiting";
  try {
    const before = await offer(business, business.day.starts.length - 1);
    const stale = await permit(business, before);
    await state("suspend", 0);
    assert.equal((await commit(business, before, stale)).ok, false);
    assert.equal(await recorded(before.request_key), 0);
    assert.deepEqual(
      await business.call(business.first, "commit_creation", {
        ...original.args,
        receipt_only: true,
      }),
      original.result,
    );
    await state("resume", 1);

    // The writer already stamped its tenant fence and consumed the permit by
    // the time this trigger reaches the test latch. Session-scoped lock on the
    // observer gives a deterministic release point without changing isolation.
    await probe.query("select pg_advisory_lock(630,1)");
    await probe.query(`create function reserve_internal.m630_pause_writer() returns trigger language plpgsql set search_path='' as $$
       begin perform pg_advisory_xact_lock(630,1); return null; end $$;
       revoke all on function reserve_internal.m630_pause_writer() from public;
       create trigger m630_pause after insert on reserve_internal.appointments for each row execute function reserve_internal.m630_pause_writer()`);
    const after = await offer(business, business.day.starts.length - 1);
    const token = await permit(business, after);
    const writer = commit(business, after, token);
    await untilBlocked(
      waitingWriter,
      "Writer did not reach the post-insert latch",
    );
    const closing = state("revoke", 2);
    // Register a handler immediately so acquisition errors surface through the awaited promise.
    closing.catch(() => {});
    await untilBlocked(
      blockedAuthority,
      "Canonical revocation did not wait for the admitted writer",
    );
    await probe.query("select pg_advisory_unlock(630,1)");
    const receipt = await ok(await writer);
    await closing;
    assert.equal(
      (
        await probe.query(
          "select reason from reserve_internal.workspace_places where grant_id=$1",
          [grant.grant_id],
        )
      ).rows[0].reason,
      "revoke",
    );
    assert.equal(await recorded(after.request_key), 1);
    assert.deepEqual(
      await business.call(business.first, "commit_creation", {
        ...after,
        receipt_only: true,
      }),
      receipt,
    );
    assert.equal(
      (
        await rpc(business.first.access, "creation_choices", {
          target: tenant,
          service: null,
          location: null,
          after_id: null,
        })
      ).ok,
      false,
    );
    await assert.rejects(state("resume", 3));
    return "Both canonical transaction orderings passed; denied intent had zero records, admitted intent had one original receipt.";
  } finally {
    await probe.query("select pg_advisory_unlock_all()");
    await authority.end();
    await probe.query(
      "drop trigger if exists m630_pause on reserve_internal.appointments; drop function if exists reserve_internal.m630_pause_writer()",
    );
  }
}
