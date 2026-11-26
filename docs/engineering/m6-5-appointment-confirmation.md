# M6.5 Appointment confirmation

The sole workspace command marks a pending Appointment confirmed. Today and Calendar retain their existing read contracts. The operator opens the Appointment, reviews its recorded terms, selects **Mark confirmed** and sees the committed revision. The detail then reloads through its authorized read. Returning to Today or Calendar requests fresh canonical data.

## Authority and transaction

The Worker requires a same-origin POST, the active Account session and matching document subject. It resolves the explicit tenant, bounds the JSON body and accepts only the expected revision and UUID request key. The server supplies the tenant, Appointment and intended target confirmation. Responses use the existing private no-store headers.

Every command and receipt lookup checks Reserve product admission, live session and consent, active membership and tenant, `tenant.read`, `appointments.read_all` and `appointments.update_all` in PostgreSQL. A verified Staff relationship supports own-scope reading. Mutation requires the independent all-scope permissions. The narrow projection returned to the browser contains only the committed revision.

| Current condition | Workspace outcome |
| --- | --- |
| PENDING and SCHEDULED, CHECKED_IN or IN_PROGRESS, with both all-scope permissions | Confirmation available at the reviewed revision |
| NOT_REQUIRED, CONFIRMED or DECLINED | Current state displayed without a confirmation action |
| CANCELLED, COMPLETED or NO_SHOW | Terminal lifecycle displayed |
| Different revision, including edits to the service, practitioner or timing | Command rejected, then authoritative detail reloaded |
| Missing or foreign Appointment | Same unavailable outcome |
| Permission withdrawal | New transaction denies both commitment and recovery |

Version 37 adds `appointments.update_all` to the capabilities the existing workspace context can report. The UI uses the verified workspace capabilities and the M6.4 detail response. The narrow command repeats eligibility checks on the same serializable snapshot as the M4 engine. The historical general-purpose confirmation delegate now checks `tenant.read` before it calls `change_appointment`, including on a receipt hit. The shared `appointment_authority` helper also serves rescheduling, cancellation, status changes and several RLS policies. Those operations retain their reviewed authority. The internal general command remains executable only by the lifecycle executor and its owner.

The existing M4 engine performs the revision compare, writes the actor, journals the change, records the idempotency fingerprint and enqueues one pending outbox event in one transaction. Booking source, original public principal, lifecycle, participants, recorded commercial terms and occupied interval are preserved. M6.5 has no notification consumer. [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [M4 lifecycle contract](operator-lifecycle.md)

## Uncertain decisions

Before dispatch, the browser records the expected revision and a random operation key under the verified subject, tenant, Appointment and confirmation operation. Only opaque identifiers and the revision enter local storage. Separate keys keep concurrent tabs from overwriting each other's pending decisions. A reload or later sign-in by the same subject can recover the decision. Clearing site data removes the device's recovery key. The canonical receipt remains in the database.

**Check confirmation receipt** performs a lookup under current authority. A matching canonical receipt returns its original revision even if the Appointment has moved on. A missing receipt means none was visible in that snapshot. **Retry original confirmation** sends the exact original key, Appointment and revision. The confirmation engine rejects any changed fingerprint. Only serialization and deadlock aborts are automatically retried, using the original parameters. Transport failures and ambiguous replies retain the local decision. After a receipt or a definitive conflict, the interface reloads detail before offering another action.

## Website migration inventory and adoption

The accepted Website foundation ends at `20261125035248`, followed by six accepted workspace candidates through `20261126044836`. This PR adds one forward candidate, `20261126053856_reserve_workspace_confirmation.sql`, at position **37**. The integration installer requires the exact 36 predecessors. Website retains canonical migration ownership and Account stays pinned at `6678951395e3fec86b5eaf8103df342cbd1ee57d`.

Version 35 retired prepared Staff decisions on membership revocation and Staff archive. Exact-ID manager revocation updated only the assignment. Another previously prepared, unused key for that same pair could therefore pass the insertion precondition. Version 37 takes the existing business Staff-link fence before explicit revocation. A successful exact-ID update retires all live decisions for that tenant/Staff/member pair in the same transaction. A stale ID cannot retire a replacement or its decisions. Other pairs keep their decisions.

During adoption, a previously explicitly revoked pair may still have unused decisions. The migration conservatively retires those unused decisions even if a timestamp suggests a later verification. Timestamps do not establish commit ordering. Existing assignments and receipts are preserved. Managers explicitly verify affected unused decisions again; the version-32 reverification requirement still applies to historical v31 assignments. [Staff-link adoption runbook](m6-4-staff-link-review.md)

A future Staff administration interface should persist the client verification key before preparation. After an uncertain verification response, call the read-only `reserve_read_staff_verification` RPC with the original pair and decision key. Only the currently authorized original manager can recover the database-issued establishment key. An absent result requires a new explicit review before another preparation. Replaying a POST to discover whether verification happened could create a decision after withdrawal.

For application rollback, remove the confirmation control and retain the database authority and Staff withdrawal corrections. Keep historical receipts and outbox rows available for reconciliation.

## Acceptance and release gates

The populated rehearsal compares the existing operational records and assignments across version 37 and exercises a historical explicit withdrawal with unused verification keys. The two-connection Staff suite observes a real PostgreSQL lock wait in both orders of establishment versus exact-ID revocation. The confirmation suite tests public and private delegates, custom capabilities, permitted lifecycle states, role and product withdrawals, revision changes, different actors' competing commands, identical retries and rollback at each required journal/receipt/outbox write. The M5 fixture confirms an Appointment created through the public transaction.

The browser journey exercises keyboard operation at three viewport sizes, losing the response after a genuine commit, losing the request before delivery, receipt lookup after reload, a later Appointment revision, subject and tenant changes and source-list refresh. [Desktop](evidence/m6-5/confirmation-desktop.png) · [Tablet](evidence/m6-5/confirmation-tablet.png) · [Mobile](evidence/m6-5/confirmation-mobile.png)

Ten measured loopback Auth/PostgREST requests per case followed two warmups on Windows. Each commit used a different eligible Appointment. Each conflict used a stale revision and fresh key. Lookup reused the committed key.

| Operation | p50 ms | p95 ms |
| --- | ---: | ---: |
| Confirmation commit | 350.05 | 649.50 |
| Expected-revision conflict | 55.05 | 149.14 |
| Same-key receipt lookup | 113.26 | 182.22 |

The full scheduling job repeats the three measurements on its own runner. The M6.4 detail benchmark continues to run, including own-scope history. Windows own-scope history continuation previously varied from 305 to 642 ms p95. [M6.4 measurements](m6-4-appointment-detail.md)

The next bounded mutation proposed for independent review is **check-in from SCHEDULED**, using the M4 transition command and the same expected-revision and recovery discipline. No Preference latency, same-tenant booking write contention, manual assistive-technology assessment, hosted Account integration, canonical migration adoption and VVB activation each require their own acceptance decision.
