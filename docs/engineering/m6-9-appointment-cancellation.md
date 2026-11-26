# M6.9 engineering handover and proposed canonical ledger amendments

## Decisions for review before the VVB pilot

**Public booking admission.** The business sets a default of instant booking, practice approval required, or public booking disabled (staff only). Services can override that default. A pending request confers no capacity reservation. Acceptance must revalidate the slot and commit through the authoritative booking engine. Booking approval governs creation. Appointment confirmation records a separate decision about an existing booking.

**Guest abuse protection.** Public activation requires an independent acceptance gate for automated submissions, frequency limits, outstanding bookings, pending requests, duplicate and suspicious bookings, contact verification options, and emergency suspension. Cover legitimate family and on-behalf bookings. Enforce limits server-side and transactionally where concurrent requests could defeat them. Assess R0-compatible infrastructure first. Production acceptance requires evidence beyond local throttling and idempotency.

**Customer identity.** Guest booking and tenant-private Customer records continue. Practice customers may book without a Veni Account. A separate architecture review will evaluate guest-only and optional global identities, customer-controlled linking and cross-practice appointment access, separation of practice-owned records, verification, consent, unlinking and protection against unauthorized matching. Matching contact details alone must never link records or confer authority.

These are proposed amendments for the canonical product ledger. Each requires separate design and engineering review before pilot activation.

## Appointment cancellation

From Appointment detail an authorized operator selects **Cancel appointment**, reviews the service, practitioner, location, local scheduled time, reference and revision, and chooses a reason. The four permitted reason codes are `CUSTOMER_REQUEST`, `BUSINESS_REQUEST`, `DUPLICATE` and `OTHER`. Dismissing the review creates no journal entry. Confirming it sends a private same-origin POST with the verified subject, reason, reviewed revision and original key. The existing independent history disclosure permissions continue to govern the detail view. The reason stays in the immutable receipt.

The database requires a registered Reserve client, live Account session and consent, active tenant and membership, `tenant.read`, `appointments.read_all` and `appointments.cancel_all`. Cancel-only and update-only operators have distinct actions. Both the legacy M4 cancellation delegate and the workspace command protect replay. M4 locks the canonical appointment, requires SCHEDULED and checks the revision before changing status. A single serializable commit records one revision, the acting operator, event time, history, reason-bearing receipt and pending `appointment.cancelled` outbox event. Confirmation, original intervals, buffers, participants, terms and booking origin survive cancellation.

The receipt lookup is scoped to the original actor and tenant. A matching receipt must agree on appointment, expected revision, cancellation operation and reason. An absent receipt permits explicit retry with the saved key and reason. An unresolved decision continues to block new decisions on the same appointment while permission is withdrawn. The journal keys for preceding operations are preserved. Rollback of the application should first withdraw new submissions while retaining receipt lookup for outstanding decisions.

## Website migration and capacity evidence

Candidate `20261126091757_reserve_workspace_cancellation.sql` follows the 40-version baseline pinned to Website `6678951395e3fec86b5eaf8103df342cbd1ee57d`. It changes the private historical cancellation delegate and workspace capability projection, then adds the public invoker and restricted private cancellation delegate. The populated rehearsal checks existing records, function definitions and ownership, policies, grants and memberships. Website owns adoption.

The authenticated transaction suite reads occupancy from another connection before commit and after injected history, receipt and outbox failures. The public booking suite obtains a real scheduled booking, cancels it and rechecks the slot through M3, M4 and M5. It repeats the read and commitment checks under notice, horizon, recurring hours, dated closures and required unavailable external, location and resource sources. Two competing bookings for released capacity may produce only one committed appointment.

The draft PR records run-specific timings for commitment, revision conflict, receipt lookup, released-slot revalidation and earlier mutations. Each scenario uses two warmups and 30 measured requests. [Desktop](evidence/m6-9/cancel-desktop.png) · [Tablet](evidence/m6-9/cancel-tablet.png) · [Mobile](evidence/m6-9/cancel-mobile.png)

The next proposed bounded mutation is marking a scheduled visit as a no-show. Review its authority, timing policy, history and release of capacity separately. Open release gates include positive connected location and shared-resource allocation, No Preference latency, same-tenant contention, Windows variability, manual assistive-technology assessment, hosted Account integration, canonical migration adoption and guest booking abuse protection.
