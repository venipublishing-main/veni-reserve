# Named practitioner reassignment

A workspace operator can change a Scheduled appointment to an explicitly selected practitioner at its recorded service and location. The default keeps the existing practitioner. A different practitioner may be selected at the same absolute start or at another available minute. The practitioner-local date defaults to the date of the original instant in the destination's schedule timezone. Every move requires a fresh comparison and explicit confirmation. A preview leaves both allocations untouched. This follows VR-143, VR-159, VR-234 and VR-235 in the [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit).

## Who may select a practitioner

The accepted v43 admission, active membership, active tenant and appointment all-scope checks apply. A new decision also requires all-scope availability read or management. The canonical roles migration describes `staff.read` as operational roster access. The destination list, a different practitioner's preview and a new cross-practitioner commitment each check this capability on the server. Owner, Admin and Reception have it by default. Custom roles can continue time-only moves without it. Receipt lookup retains the original appointment authority requirements.

The list returns the current staff ID, reviewed revision and eligible alternatives as ID and display label. Its tenant joins require active and named-bookable staff, service, location and all three enabled eligibility relationships. The UI distinguishes duplicate labels by staff ID. Listing identifies possible assignments. The named day independently checks the destination's hours, exceptions, timezone, grid, booking window, occupied intervals and required capacity providers through the accepted M3/M4 contracts. A required unavailable provider blocks commitment.

## Reviewed terms, transaction and recovery

The digest binds tenant, appointment, revision, service, location, destination staff ID, practitioner-local date, business timezone, operational display (including location and practitioner timezones) and the accepted database-clock validity bucket. Current and previous three-minute buckets are accepted. The M4 fingerprint also binds the exact selected absolute start and request key within the actor's operation namespace. The digest supplies review consistency. A fresh server-side authority check and the serializable M4 transaction establish the actual booking decision.

Preview and commitment use the destination's staff-service overrides and compare the resulting price, currency, duration and both buffers with the recorded booking. A material change requires separate terms review. The committed M4 result is checked again before the transaction returns. Amounts stay private. The original practitioner's current overrides do not participate in pricing a different practitioner.

The existing journal stores the reviewed fixed service, location, selected practitioner, absolute start, revision, digest and operation key in the original subject/tenant/appointment scope. Lost requests, lost replies and later appointment changes use the same receipt path. V43 fingerprints stay recoverable. The version change retires uncommitted v43 previews, which require a new review. Own-scope appointment detail follows the live assigned staff link after commit. Customer, participants, public principal, reference and confirmation survive reassignment.

## Migration and acceptance

Website owns canonical adoption of the version 44 candidate after the accepted 43-version ledger, pinned to Website `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The migration adds two public invoker RPCs and their private lifecycle-executor delegates, extends eight column privileges on existing RLS-protected catalogue tables, and updates the time-only day delegate and workspace commit delegate. No new tables are required. The existing time-only RPC delegates to the same named day implementation. The populated upgrade records a real v43 move, checks stored data and catalogue changes, reassigns the appointment, and recovers its original receipt.

The shared request function is stable across routine workspace renders. Day reads cancel when the selection changes. The roster is fetched independently of date changes, allowing selection even when the original practitioner's terms have changed. The single-practitioner day still uses the v43 grid and canonical M4 check for the first selectable start. Commitment independently revalidates the exact requested instant. The complete job reports 30 measured requests per scenario after two warmups for reassignment and the v43 time-only path.

## Review boundary

The workspace limits moves to equal recorded terms, the same service and location and an explicitly named destination. The historical M4 interface still supports a broader set of changes. Reconciling all production-callable rescheduling paths remains a release requirement. Website migration adoption, hosted Account integration, manager-facing no-show settings, guest abuse protection, booking admission modes, tenant-private customer identity and explicit linking, connected capacity, No Preference scalability, same-tenant contention, Windows variability and manual assistive-technology acceptance retain their independent gates.

The next bounded slice should reconcile production-callable rescheduling entry points around a documented caller and terms policy, with compatibility fixtures for historical receipts, before introducing a location or service change.
