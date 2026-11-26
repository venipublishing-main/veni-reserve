# Operator-confirmed appointment no-show

A Scheduled appointment stays Scheduled until an authorized operator confirms **Mark no-show** in Appointment detail. Today flags a potential no-show once the grace period elapses. The signal disappears when the appointment leaves Scheduled. This follows the [Master Product Ledger, section 18, VR-265 and VR-1208](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit).

## Timing and authority

The proposed default is 15 elapsed minutes after the scheduled service start. Zero makes the exact scheduled start eligible. The proposed inclusive range is 0–1,440 whole minutes. The database compares epoch instants using the canonical scheduling clock, including through DST transitions. Each new decision checks the tenant’s current setting. Detail displays the reviewed revision, local service time, timezone, grace, reference, practitioner, location and effect on occupied capacity.

Tenant settings managers read `reserve_read_no_show_grace(target)` for `revision` and `no_show_grace_minutes`, then call `reserve_save_no_show_grace(target, expected, minutes)`. An accepted write increments the shared settings revision and appends an actor-attributed settings change. A stale revision requires rereading the settings. This slice exposes configuration through these RPCs.

Both the workspace and the legacy status command require a registered Reserve client, current session and consent, active tenant and membership, and all three capabilities `tenant.read`, `appointments.read_all` and `appointments.update_all`. The database checks the source state and expected revision in the serializable M4 transaction. A premature decision receives `too_early` and can be reviewed again later.

## Commitment and recovery

The Worker uses the existing appointment decision paths, with POST to `appointments/{id}/no-show` or its `/receipt` suffix. The body contains the reviewed `expected` revision and a UUID `request_key`. M4 fingerprints the exact target status. The wrapper projects `target_status: NO_SHOW` after validating that fingerprint. A matching historical receipt can be recovered after settings or lifecycle changes. Live operator authority is required for each lookup. A missing receipt leaves the decision available for an identical retry. Device journals retain their original operation, user, business and appointment scopes.

The canonical transition increments the revision, appends immutable history and one pending status-changed event, records the receipt and releases the active occupied interval on commit. Historical times, terms, confirmation, participant, origin and customer remain available. A prospective start that overlaps the released interval still has to satisfy all M3–M5 availability, notice, hours and provider checks. The original past start is ineligible.

## Migration and acceptance

Website retains canonical adoption of the forward candidate `20261126101047_reserve_workspace_no_show.sql`, following the 41 accepted versions. Version 42 extends the M2 settings table. It updates the legacy transition and two read projections, adds two scoped settings RPCs and the workspace command, and introduces one private elapsed-time predicate. The disposable upgrade suite compares row data, prior settings, function owners and definitions, execution and column privileges, policies and role memberships. It commits a historical no-show before installing version 42 and replays the original receipt afterwards.

The complete CI job exercises Auth/PostgREST and public booking capacity. The workspace job captures desktop, tablet and mobile review screenshots. Transaction and capacity benchmark output lists warmups, sample count, median, p95 and maximum.

## Independent decisions

The proposed next slice is operator rescheduling of a Scheduled appointment, with a reviewed original revision, scoped authority and fresh capacity revalidation. Guest abuse protection, booking-mode configuration, deferred global customer identity, tenant-private customer records and explicit identity linking remain separate. Connected capacity providers, No Preference latency, same-tenant write contention, Windows latency variability, manual assistive technology, hosted Account integration and Website adoption remain independent release gates.
