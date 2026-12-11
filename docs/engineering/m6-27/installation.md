# M6.27 staff installation review

**Decision on 11 December 2026 — keep hosted execution closed.** The candidate is disabled by default. The [execution proposal](restricted-stage.md) requires independent Website, Account, operations and network decisions before Ian can be asked. No general feature release is proposed.

## Engineering basis

[Reserve #84](https://github.com/venipublishing-main/veni-reserve/pull/84) is stacked on [#83](https://github.com/venipublishing-main/veni-reserve/pull/83) at `944401d656f580c29ff61130f92c6ad165085b8a`, whose PR base is `f195e428e5f83c45e556748d5e24658a2d9b5cd7` and immediate Git parent is `d224fae4d1527a432151eeb5c4e9e6ae45870081`. Use the exact review head and job links recorded on #84, never a floating branch for approval.

The [preserved measurements](accepted-m626.json) come from [Linux job 149718084437](https://github.com/venipublishing-main/veni-reserve/actions/runs/48706247132/job/149718084437) and [regression attempt 2](https://github.com/venipublishing-main/veni-reserve/actions/runs/48706247091/attempts/2). The two 25-minute runs produced 100 independent bookings, 250 transitions and 350 verified receipts. Logical commit p95 was 446 and 396 ms. The four-hour Chromium run renewed access by explicit sign-in, exercised offline recovery, restart and withdrawal, and retained the 300-second policy. The 1,206 infrastructure samples, comparison arms, dependency outcomes and failures remain separate from M6.27. The guarded ten-way comparison admitted 16 and refused 24 of 40. The original independent commercial control committed 12 of 40. Neither test grants commercial scale approval. The shift was not repeated.

## Transport and authority

1. An exact origin, encrypted Account cookie and current Account checks establish the operator. The Worker verifies the matching subject, tenant context, capability and request shape. The Worker creates its own headers. Client headers cannot select a verifier, dispatch destination or permit.
2. For the configured tenant, the Worker uses the existing pinned Supabase HTTPS endpoint with redirect following disabled, a publishable key and the original operator JWT. Only the admission call additionally carries the installation secret. PostgREST is network-reachable. The extra credential and database checks make the operation private at the application layer. There is no claim of a private network link. A network-only requirement would block this design pending a separate decision.
3. The [Website SQL candidate](../../../integration/veni-publishing/supabase/migrations/20261211102752_reserve_staff_dispatch.sql) stores a SHA-256 verifier and one row at most per installation for temporary permits. The NOLOGIN, NOINHERIT, NOBYPASSRLS role `reserve_dispatcher` can read installation policy, read/insert/delete permits, and call the narrow subject check. It has no business or Auth table access and cannot invoke the booking executor. Temporary creation privileges and installation membership are revoked. The subject helper returns only a live admitted actor or null. Both new tables are private with RLS. No provider administrator, service role, database URL, operator password or signing key enters the Worker.
4. The authenticated dispatch RPC runs at READ COMMITTED. After current authorization, one nonblocking transaction lock per tenant and subject rejects concurrent tabs. A blocking per-tenant transaction lock orders the remaining arrivals. A live permit rejects further grants to its holder. The next operator waits at most the remaining deadline, polling the committed permit every 20 ms while holding the tenant lock. No sleep holds an authoritative booking transaction. There is no session lock, persistent socket or pool affinity between RPCs. Hash collisions can cause a conservative refusal. This bounds admitted work, not raw HTTP requests or pre-authentication load.
5. The booking RPC receives only the opaque one-use permit and the original operator credentials. The installed SERIALIZABLE writer checks current authority, tenant, session, command, actor, intent, expiry and accepting state. Permit deletion is atomic with the existing authoritative transaction. Rollback restores it, including for the original bounded serialization retries. The existing generation fence, snapshot/review, eligibility, capacity exclusion, allocation, evidence, history, receipt and outbox still decide correctness. A concurrent configuration or membership change may serialize first or invalidate a review. No guard result grants business authority.
6. Once a writer consumes a permit its uncommitted deletion still blocks competing deletion and reinsertion. Losing the dispatcher, caller or its connection cannot release the writer's transaction lock. An authorized immutable receipt hit can return immediately. On a miss the Worker retires the matching actor/key/command via a separate transaction. Lock conflict or timeout means **unresolved**. Only successful retirement followed by a fresh authorized receipt read can return a usable negative for a previously dispatched call. A delayed writer then cannot consume the old permit. Preserve tenant, original identity, exact payload and operation key across reconnect. Reauthenticate the original operator. Never replace an uncertain key. A direct negative read alone is provisional. A retry must use the same intent and current authority.
7. The 10,272 ms trace had 5,199 ms of Account work followed by 5,073 ms of context including its RPC. The exact slow hop was not identified. One absolute five-second Worker budget now covers both Account calls, context, admission and all dispatch attempts. SQL caps permit lifetime to that deadline and at most five seconds. Reconciliation gets its own bounded request with no permission to create. Already dispatched transactions may finish after client timeout. Clock skew, slow ingress and external queueing need hosted observation. This is a dispatch deadline, not a promise to cancel committed work.

### Route review

| Workspace actions | Database boundary for an enrolled tenant |
| --- | --- |
| Named creation, assisted capture, retiring an expired assisted offer | Both commit RPCs enter `write_reviewed_booking`. An immutable read can return without writing. The earlier unreviewed creation signature is receipt-only. |
| Reschedule, change practitioner | Both use `move_scheduled_appointment`. A new move passes the permit, current review and named location checks. |
| Confirm, check in, start, complete, cancel, no-show | Six RPCs enter `change_appointment`. An exact prior fingerprint returns before consumption. A miss requires a matching command permit, including through earlier lifecycle wrappers. |
| Receipt lookup | Same operator and permission checks. Recovery can settle an unresolved key while paused. Lookup cannot allocate. |
| Guest, request conversion and other writers | Enrollment forces staff-only or suspended admission. Approval-required conversion therefore fails its live policy check. Keep publication and guest ingress closed. Manager and membership writes retain their own authority and existing transaction fences. |

Without installation rows, v59 behavior continues. Enrolled tenants with a missing or incorrect Worker binding fail closed at the writer. Do not delete policy or enrollment to switch off operations. Pausing blocks new dispatch and new consumption on a fresh snapshot. Drain any earlier transaction before declaring quiescence.

### Alternatives considered

* The old Vite bridge and administrator connection remain disposable. An in-memory mutex or per-isolate connection limit cannot coordinate separate Workers.
* A direct TCP driver, Supavisor session socket or [Hyperdrive](https://developers.cloudflare.com/hyperdrive/platform/pricing/) needs another database credential, configuration and connection budget. Session state across independent pooled requests cannot carry the lock. The selected design uses each transaction's own lock and a durable one-use handoff.
* A queue, Durable Object, extra database or privileged booking proxy would add an authority or recovery dependency. HTTP-only advisory locks released before dispatch leave a gap. No additional service or paid entitlement is assumed.

## Inspect the synthetic practice

Use a clean disposable checkout with Node 24, pinned pnpm dependencies, Python, Git, Docker and no local Worker secrets. Supply Website #45 and the Arcana fixture at the exact hashes in the [proposal](restricted-stage.md). Reserve ports 59420–59422 and 59431–59433. The launcher checks source hashes and refuses an occupied local project or volumes. Use a local Docker daemon only. Windows opens Edge. On a Linux desktop install Chromium with the pinned Playwright CLI.

```sh
corepack pnpm install --frozen-lockfile
npm install --prefix .tmp/edge --no-save playwright@1.61.1 @supabase/supabase-js@2.119.0
node local/workspace/installation/preview.mjs <Website-checkout> <Arcana-checkout>
```

Append `--prepare-only` for a source-only check. Close the main browser to stop the fresh disposable stack. The preview uses genuine disposable Account sessions. Keep the first walk under five minutes and sign in again if required. No real person, diary export, contact or patient information belongs here.

* **Manager, one minute.** Inspect the one synthetic site, roster, booking limits and a service. Identify each mandatory constraint. Leave any service with unresolved rooms, equipment or diary ownership out of scope.
* **Reception, two minutes.** Find the synthetic Alex Lake, review one correction, then select a named practitioner on an open future day. Review and create once. Find the visit on the calendar, confirm it and verify the revision from the second desk. Show how to stop and check an original receipt before retry.
* **Owner, one minute.** Agree who runs the single downtime diary, who reconciles it and who authorizes reopening. Complete the [VVB decision sheet](../m6-25/practice-decisions.md) using aggregate answers only. Its older Windows launch command is superseded here. Record roster, coverage, sites, hours, services, durations, buffers, rooms, equipment, Setmore and other writers, normal/peak demand, required questions, consent, communications, fallback, manager and deputy. Five practitioners is a test limit only.
