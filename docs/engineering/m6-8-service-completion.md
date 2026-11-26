# Complete service in Appointment detail

An authorized operator can record completion of an in-progress service. Appointment detail shows the reviewed revision, asks the operator to confirm the decision, and explains its effect on occupied capacity. The event time records when the operator acted. Scheduled times and buffers continue to describe the original booking. [Product ledger, VR-132 and VR-135](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [M4 lifecycle contract](operator-lifecycle.md)

## Authority and transaction

The same-origin Worker command and receipt lookup use POST at `/api/workspace/tenants/{tenant}/appointments/{appointment}/complete-service` and its `/receipt` child. Both require the verified document subject and return private, uncached responses. The command accepts the expected revision and a UUID request key. PostgreSQL requires an approved Reserve OAuth client, live Account session and consent, active tenant and membership, and all three capabilities: `tenant.read`, `appointments.read_all`, and `appointments.update_all`. Own-scope Staff can read an assigned visit.

The private delegate checks IN_PROGRESS and the expected revision inside the same serializable transaction as M4's locked transition. M4 records one new revision, one immutable history event with the authenticated actor and canonical time, one receipt, and one pending outbox event. The independent confirmation state, participants, booked terms, practitioner, location, public origin and original service interval survive completion. Completed visits remain readable in detail, Today, and Calendar.

## Capacity and recovery

M4's active occupancy predicate excludes COMPLETED. The stored occupied range remains available for historical inspection. Other transactions continue to observe active occupancy until commit. An injected history, receipt or outbox error rolls the entire transition back.

The public booking rehearsal records a synthetic customer's booking, confirms it, checks it in, starts the service, and completes it. It queries the same future start through M3 availability and exercises both M4 operator and M5 public commitments before and after release. Each subsequent booking runs the authoritative eligibility and capacity checks again. The test reinstates constraints individually, including minimum notice, horizon, working hours, a dated closure, and required external occupancy, location hours, location capacity and shared resources. The present integration fails closed when any required source is unavailable. A positive capacity allocation from an external location or resource provider requires a connected provider.

Status receipts bind tenant, actor, request key, Appointment, reviewed revision and exact target. Lookups reauthorize before reading a receipt. A retry checks the receipt before evaluating current lifecycle. For completion, PostgreSQL also verifies that immutable history identifies IN_PROGRESS at the reviewed revision. This preserves M4's historical direct SCHEDULED-to-COMPLETED operation and prevents its receipt from satisfying the narrower workspace action. The Worker validates the projected COMPLETED target on commitment and recovery.

The browser retains uncertain decisions under the original subject, tenant, Appointment and operation. An absent receipt permits explicit retry with the original key and revision. Cancelling the confirmation prompt leaves the Appointment in progress. A stale decision refreshes the canonical detail. Withdrawing a session, consent or capability also withdraws receipt access. [Desktop](evidence/m6-8/complete-service-desktop.png) · [Tablet](evidence/m6-8/complete-service-tablet.png) · [Mobile](evidence/m6-8/complete-service-mobile.png)

## Migration and verification

Version 40, `20261126083319_reserve_workspace_complete_service.sql`, follows the 39-version ledger of Reserve PR #64 and Website `6678951395e3fec86b5eaf8103df342cbd1ee57d`. It adds an authenticated public invoker function and a private function owned by the lifecycle executor. The clean rehearsal verifies the ordered manifest. The populated rehearsal compares existing records, function definitions and owners, grants, policies and role memberships, and verifies the precise two-function addition. Website owns canonical adoption. [Accepted M6.7 dependency](https://github.com/venipublishing-main/veni-reserve/pull/64)

The scheduling CI job exercises public and private authority, five operator roles, historical receipts, concurrency and rollback. Two warmups precede 30 measured requests per command, conflict, and receipt lookup. The released-slot M3 benchmark uses the same sample sizes. The PR records timings and run links for the submitted revision. For application rollback, withdraw new completion submissions while retaining existing receipts and their lookup path.

The next proposed slice is explicit cancellation of a scheduled Appointment, with its own authorization, reason capture, capacity-release verification and receipt recovery. No Preference latency, same-tenant write contention, Windows latency variability, manual assistive-technology assessment, hosted Account integration and Website migration adoption remain separate release gates.
