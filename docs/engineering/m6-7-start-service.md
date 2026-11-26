# Start service in Appointment detail

An operator can start a checked-in Appointment with any confirmation state. The command advances the lifecycle to IN_PROGRESS and the revision by one. The immutable history event records when the operator acted. The scheduled service interval, buffers, occupied capacity, practitioner, Location, Customer, participants, confirmation and recorded terms stay intact. [Master Product Ledger, VR-132 and VR-135](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [M4 lifecycle contract](operator-lifecycle.md)

## Authority and receipts

Appointment detail derives the action from the current lifecycle and verified tenant capabilities. Its same-origin POST to `/api/workspace/tenants/{tenant}/appointments/{appointment}/start-service` requires the verified document subject, expected revision and durable request key. The Worker supplies the target IN_PROGRESS. Responses use the private no-store policy.

Both the command and its `/receipt` lookup require active Reserve product admission, a live Account session and consent, active tenant and membership, `tenant.read`, `appointments.read_all` and `appointments.update_all`. PostgreSQL rechecks these in the serializable transaction. Own-scope Staff access remains read-only.

The new RPC calls the historical status-transition delegate hardened in version 38. M4 locks the canonical Appointment, checks its revision and transition, updates it, journals the actor and event time, inserts the receipt and enqueues one pending outbox event in a single transaction. No provider delivery occurs in that transaction.

M4 partitions status receipts by tenant, actor, operation category and request key. Its payload fingerprint binds the Appointment, expected revision and exact target status. Reusing a check-in key for Start service or a Start service key for check-in returns an idempotency conflict on both commitment and lookup. A successful Start service RPC projects `target_status: IN_PROGRESS` after M4 verifies the fingerprint. The Worker checks this discriminator on both paths, including the Appointment ID, operation and committed revision. Check-in retains its original response shape.

## Operator decisions

| Current condition | Available decision or outcome |
| --- | --- |
| SCHEDULED | Check in; Mark confirmed is available if confirmation is pending. |
| CHECKED_IN | Start service; Mark confirmed is available if confirmation is pending. |
| IN_PROGRESS | Mark confirmed is available if confirmation is pending. |
| Terminal lifecycle | Read current details and history. |
| Any unresolved decision on this Appointment | Look up the original receipt. An absent receipt permits explicit retry using the same operation, key and revision. |
| Stale revision | Read the refreshed Appointment before making a new decision. |
| Recovered receipt | Display the original committed revision and reload current details. Today and Calendar use their existing reads. |

All three decisions share the device journal. Keys are scoped to subject, tenant, Appointment and operation. Existing confirmation and check-in key names and payloads are preserved. Clearing site data removes that device's recovery references. The authoritative receipts remain in PostgreSQL.

## Website migration and verification

The forward candidate `20261126075021_reserve_workspace_start_service.sql` follows the exact 38-version ledger pinned to Website `6678951395e3fec86b5eaf8103df342cbd1ee57d`. Version 39 adds one authenticated public invoker function and one private delegate owned by the restricted lifecycle executor. The populated upgrade compares existing records, function definitions and ownership, execution and object grants, RLS policies and role memberships. The intended additions are those two functions and their authenticated execution grants. Website owns canonical adoption.

The scheduling job measures confirmation, check-in and Start service in the same environment. Each commit, stale-revision and same-key lookup scenario uses two warmups followed by 30 measured Auth/PostgREST requests, reporting median, p95 and maximum. [M6.6 timing reference](https://github.com/venipublishing-main/veni-reserve/pull/63)

The browser journey exercises receipt recovery, independent tabs with different reviewed revisions, real sign-in changes, keyboard operation and the updated lists. [Desktop](evidence/m6-7/start-service-desktop.png) · [Tablet](evidence/m6-7/start-service-tablet.png) · [Mobile](evidence/m6-7/start-service-mobile.png)

For an application rollback, withdraw new Start service submissions and keep receipt lookup available for outstanding keys. The next proposed bounded mutation is explicit completion from IN_PROGRESS through M4. No Preference latency, same-tenant contention, Windows latency variability, manual assistive-technology assessment, hosted Account integration and canonical adoption retain separate release gates.
