# Operator Appointment changes

M4.3 extends the [M4.2 creation transaction](operator-booking.md) on `65c37d0a344ac251ce1cb56cbb38deb808a38509`. Website owns adoption of the [forward migration candidate](../../integration/veni-publishing/supabase/migrations/20261123074920_reserve_appointment_lifecycle.sql) after M4.2. The five public functions are local integration contracts for an authenticated business operator.

## Operations

Every call requires the approved Reserve client, current user, live session and consent, ACTIVE tenant, active Membership and `appointments.read_all`. The database checks the additional capability for the command, including when returning a previous receipt. An own-only Staff membership has no authority here.

| Public RPC (prefix `reserve_`) | Additional capability | Arguments after tenant and Appointment UUID | Effect |
| --- | --- | --- | --- |
| `operator_appointment` | — | None | Current revision, reference, assignment, start/end, status and confirmation. |
| `reschedule_operator_appointment` | `appointments.update_all` | Expected revision, request UUID, Service/Location UUIDs (null keeps current), absolute start ms, selection, practitioner | Move a SCHEDULED Appointment. NAMED binds the practitioner. NO_PREFERENCE requires null and uses the complete ordered candidate set. |
| `cancel_operator_appointment` | `appointments.cancel_all` | Expected revision, request UUID, reason | SCHEDULED → CANCELLED. Required category is CUSTOMER_REQUEST, BUSINESS_REQUEST, DUPLICATE or OTHER. |
| `transition_operator_appointment` | `appointments.update_all` | Expected revision, request UUID, target status | SCHEDULED → CHECKED_IN, COMPLETED or NO_SHOW. CHECKED_IN → IN_PROGRESS. IN_PROGRESS → COMPLETED. |
| `confirm_operator_appointment` | `appointments.update_all` | Expected revision, request UUID, target confirmation | Set NOT_REQUIRED, PENDING, CONFIRMED or DECLINED on a capacity-consuming Appointment. The operational status stays intact. |

The restricted executor uses RLS and column grants. The fixed-signature wrappers select the action. Only the executor can invoke the private shared command. The read projection omits Customer identity, notes and reason. Cancellation uses a private enumerated category to avoid collecting patient information. Source and actor are derived server-side. Staff records and Auth users retain their independent identities.

## Transaction and capacity

1. Start at SERIALIZABLE, check authority and input, then reconcile an existing receipt. Match the full typed fingerprint, including expected revision, before returning the original Appointment UUID, operation and committed revision.
2. For a new command, update the M4.2 tenant generation row, then lock the exact tenant/Appointment row. Creation, configuration and competing changes share the fence. A conflicting committed generation forces a fresh transaction. Read and compare the current revision and lifecycle eligibility.
3. Creation and rescheduling call the same private assignment resolver. It evaluates current M3 Service-day inputs, eligibility, local working periods, exceptions, both buffers, trusted sources and final database-clock notice/horizon. Creation passes a null exclusion. A move passes only the verified Appointment ID from this tenant. Other canonical occupancy is retained. A mandatory external, Location or Resource source without authoritative protection blocks the affected proposal. Named requests reject a conflict. No Preference reevaluates its complete roster in Staff sort-order and UUID order.
4. Update the existing row using tenant, ID **and expected revision** in the SQL predicate. The database retains the old capacity until commit. The M4.1 GiST exclusion enforces the new buffered half-open range. A move refreshes the scheduling snapshot, preserves identity, booking source, creation timestamp, primary participant and reference, and leaves the status SCHEDULED. If assignment and snapshot match exactly the result is `no_change`. A change in effective rules alone is journalled. Cancellation and other transitions use the M4.1 graph. Cancellation needs the tenant fence and never contacts a provider or resolves availability.
5. The existing trigger appends the previous and new snapshots, actor, server action source, timestamp and changed fields. Insert an immutable private command receipt and one pending outbox event referencing this exact history revision. The receipt supplies the operation and restricted reason for the journal. Its unique tenant/Appointment/revision key also prevents two receipts for one revision. A failed constraint, journal insert, receipt or outbox insert rolls the entire transaction back.

The outbox retains its existing UUIDs, history FK and uniqueness constraint. Creation remains at revision 1. Rescheduled, cancelled, status_changed and confirmation_changed events require revision 2 or later. Each is prefixed with `appointment.`. There is no external I/O in the transaction.

## Retries and failure handling

The receipt identity is tenant + verified user + operation + caller-generated UUID. Keep one request and key until the outcome is known. Sending the unchanged command again after a later revision returns the original receipt. A new operation with the same UUID has a distinct scope. Receipts last for the lifetime of the Appointment. No-op rejections consume no key.

| Result | Meaning and handling |
| --- | --- |
| `unauthorized` | Reauthorise. The operation or receipt is unavailable to this caller. |
| `subject_unavailable` | Unknown or foreign Appointment or subject. No private identity is returned. |
| `invalid_input`, `unsupported_operation` | Correct the command, selection, whole-minute instant, reason category or target value. |
| `invalid_state`, `no_change` | Lifecycle blocks the operation, or it would create an identical revision. |
| `revision_conflict` | A different change committed. Read the current tenant-scoped projection and reconsider. |
| `idempotency_conflict` | The same key was already committed with different arguments. |
| `ineligible`, `booking_window`, `unavailable_start`, `capacity_conflict` | Current configuration or occupied capacity prevents the move. The original allocation remains. |
| `required_source_unavailable`, `policy_unavailable` | Provision or restore the required authority before retrying. |
| `40001` / `40P01` | PostgreSQL aborted the attempt. The server adapter retries in a fresh transaction up to three total attempts with the same command and key, then reports `retry_exhausted`. |
| `transaction_unavailable`, `outcome_unknown` | A handled database failure rolls back. After a timeout, lost response or malformed receipt, reconcile by submitting the same command/key. |

## Rehearsal, verification and M4.4 handover

For the populated rehearsal, prepare the disposable stack with `--through-m42`, run the operator creation suite, then run `lifecycle-upgrade.mjs`. It compares ordered complete-row digests and row counts for Appointments, participants, history, creation receipts and outbox before and after migration. Normal stack preparation includes M4.3. Run both operator suites after upgrading. [Upgrade rehearsal](../../local/practitioner-schedules/lifecycle-upgrade.mjs) · [Mutation and concurrency tests](../../local/practitioner-schedules/operator-lifecycle.mjs)

The synthetic two-practitioner test times six successive No Preference moves via loopback OAuth/PostgREST. A local Windows Docker Desktop run returned 473–514 ms per request. This workload measures one operator moving one Appointment in a tenant without competing traffic. The tenant-wide fence serialises concurrent writes and configuration changes. The M3.10 baseline remains about 3.8 seconds p95 at 20 eligible Staff, 10/14 timeouts at 50 and 14/14 at 100. Keep the large-roster hosted-release blocker open. [M3 performance evidence](m3-performance.md)

For M4.4 acceptance, replay the populated upgrade, repeat competing create/move/cancel and injected-failure tests, and measure fence wait time, retry rate and roster projection cost under realistic contention. Review narrower locking only with equivalent protection for configuration and every consumed subject. Website migration adoption, policy provisioning, Customer provisioning, external occupancy and allocation authority remain separate release dependencies. Hosted adoption and dispatch require independent approval. Browser-facing code is unchanged, so this slice requires no additional Edge browser acceptance.
