# Workspace Appointment check-in

## Operator contract

A scheduled Appointment can be checked in with any recorded confirmation state. Check-in records arrival and advances the canonical revision once. Both SCHEDULED and CHECKED_IN occupy the same buffered interval. Confirmation, participants, practitioner, location, customer, times and commercial terms survive the transition. The ledger sets no arrival-time window. [Master Product Ledger, VR-132 and VR-135](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [M4 lifecycle and transaction](operator-lifecycle.md)

The workspace accepts a same-origin POST to `/api/workspace/tenants/{tenant}/appointments/{appointment}/check-in`. The body contains only `expected` and `request_key`. The Worker checks the verified document subject, retains private no-store responses and supplies the intended transition. PostgreSQL checks Reserve admission, live session and consent, the active tenant and membership, and all three capabilities on commands and receipt reads: `tenant.read`, `appointments.read_all` and `appointments.update_all`. A Staff link can authorize reading an assigned Appointment. It does not authorize either workspace mutation.

The narrowly scoped RPC delegates to the existing serializable M4 command with the fixed target CHECKED_IN. M4 locks the row, compares the expected revision and checks the lifecycle graph. Its original history trigger, mutation receipt and pending outbox event record the operator and revision in one transaction. A competing decision gets a revision conflict. The workspace reloads the current Appointment before the operator can choose another action.

## Interaction and recovery

| Situation | Operator experience |
| --- | --- |
| SCHEDULED and PENDING | Both actions are offered. Selecting one records only that decision. |
| Confirmation recorded first | After refresh, check-in remains available for a scheduled Appointment. |
| Check-in recorded first | After refresh, confirmation remains available when pending. |
| Lost request or response | Both new actions are withheld. The original subject can check the original receipt, including after reload or signing in again. |
| Receipt absent | The lookup performs no mutation. The operator can explicitly retry the same intended action, key and expected revision. |
| Receipt recovered | The workspace shows the revision that committed, then fetches the current revision. |
| Access withdrawn | Both command and recovery recheck present database authority. |
| Concurrent browser decisions | Independent keys cannot overwrite each other in storage. The first database commit advances the revision. Any competing command reviewed at the old revision must reconcile. |

The device journal retains the M6.5 confirmation key prefix and the existing two-field payload. Check-in uses a separate prefix. Both are scoped to the signed-in subject, tenant and Appointment. Recovery uses the operation-specific RPC and verifies the returned Appointment, operation and revision. The canonical M4 fingerprint also binds the exact intended status. Clearing browser storage loses that device's recovery reference. The canonical receipt persists.

## Website adoption and review

The Website dependency is pinned to `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The candidate `20261126065152_reserve_workspace_check_in.sql` follows the 37 accepted ledger versions. It grants authenticated execution on one invoker RPC and its private delegate. It adds the tenant-read check to the historical status-transition delegate, including receipt hits. The M4 shared authority helper, schema tables and policies are unchanged. The populated rehearsal compares operational data, Staff decisions and existing function ACLs before and after adoption, then checks the two new grants for authenticated, anonymous and service roles. Website owns canonical adoption.

The Edge journey checks keyboard focus and viewport fit with confirmation and check-in available together. [Desktop](evidence/m6-6/check-in-desktop.png) · [Tablet](evidence/m6-6/check-in-tablet.png) · [Mobile](evidence/m6-6/check-in-mobile.png)

The scheduling job benchmarks confirmation and check-in on the same runner using two warmups and 30 measured requests per scenario. It reports median, p95 and worst observed round-trip latency for commits, stale revision conflicts and receipt reads. [M6.5 historical measurements](m6-5-appointment-confirmation.md)

To roll back the workspace action, withdraw the client control while retaining receipt recovery for outstanding operation keys and the historical delegate's authority correction. Pending outbox records remain available to the existing system.

The next proposed bounded action is **start service**, from CHECKED_IN to IN_PROGRESS, using its own explicit intent and receipt recovery. No Preference latency, same-tenant contention, Windows own-scope history variability, manual assistive-technology assessment, hosted Account integration and canonical migration adoption remain independent review items.
