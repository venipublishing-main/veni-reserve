# Authoritative booking windows (M3.7)

## Operational policy

Each eligible Service-day projection includes a `booking_window` with `evaluated_at`, `timezone`, `min_notice_minutes`, `max_advance_days`, `earliest` and `latest`. Instants use Unix epoch milliseconds. The pre-existing top-level notice and horizon fields retain their raw Service values. The operational readers use the resolved window.

| Field | Resolution | Valid configured values |
| --- | --- | --- |
| Minimum notice | Service value, otherwise tenant default | 0–525600 elapsed minutes |
| Maximum advance | Service value, otherwise tenant default | 1–3650 location-local calendar days |
| Policy timezone | Location timezone override, otherwise tenant timezone | M2-validated IANA timezone |

Null inherits independently for each attribute. Explicit zero notice permits a start at the evaluation instant. A missing effective value produces an empty list and `invalid_configuration` for an otherwise structurally eligible day. Staff–Service relationships retain their existing duration, buffer and eligibility responsibilities.

Both operational RPCs use a stable statement snapshot and PostgreSQL `statement_timestamp()`. No Preference uses the same instant, Service and Location for every practitioner and date. The authenticated RPC signatures accept only the existing identity, date and selection arguments. The server reader accepts the grid interval as its remaining context. The [constraint registry](./location-resource-constraints.md) supplies Location hours and capacity. A separate [occupancy adapter](./occupancy.md) resolves busy time. Administrators receive the same start decisions as Reception.

The earliest permitted start equals the evaluation instant plus notice. The database rounds fractional milliseconds upward at the wire boundary. The final permitted date is the original instant's **location-local date plus N calendar days**. The inclusive latest start is the minute before the first occurrence of the following midnight. If a forward offset change skips that midnight, the database resolves the final day's 23:59 directly. An unresolvable boundary fails closed. A practitioner in another timezone still works on their own pinned schedule and grid.

For a New York location evaluated at 22:00 on 7 March 2026, 30 minutes of notice permits the first otherwise valid start at 22:30. A one-day horizon ends at 23:59 EDT on 8 March (03:59 UTC on 9 March), including the spring transition. A start at the next midnight receives `beyond_horizon`. Service duration and buffers may extend past the horizon if the ordinary occupancy checks pass. When notice extends beyond the final date, no starts are available. For a structurally valid, on-grid start the evaluator checks notice first, then horizon. Existing M3.1–M3.6 rules still apply to candidate starts and No Preference assignment.

## Managing the defaults

Configure the M2 business profile first. An authorised administrator reads `public.reserve_read_booking_defaults(target)`, then calls `public.reserve_save_booking_defaults(target, expected, notice, horizon)`. Supply both values, including explicit nulls when clearing either. The result contains the current settings revision and both tenant defaults. Revision zero means the M2 profile has yet to be created. Successful updates increment the shared M2 profile revision and append the pair of values to the immutable M2 journal with the user and membership IDs. A stale expected revision returns HTTP 409. Re-read before retrying. The original profile RPCs keep their response shape and preserve both defaults on profile edits.

Management requires the approved Reserve OAuth client, live user session and consent, enabled tenant and `tenant.settings_manage`. The settings executor's existing RLS applies. Authorised availability readers, including Reception, obtain the effective window through the Service-day and No Preference RPCs. Their permissions on catalogue and settings management remain separate.

## Website adoption and PR #37 reconciliation

Website owns adoption of `20261122105114_reserve_booking_window.sql` once, after M3.6 and the canonical M2 ledger. The candidate extends the existing settings and settings-history rows, grants two management RPCs and extends the private Service-day projection. Reconcile its migration identifier in the Website ledger before rollout. Existing rows start with nullable defaults. The existing M3 approved-client predicate still needs an environment-specific binding before staged use.

PR #37 collects draft `min_notice_minutes` and `max_advance_days`. Keep those draft fields as user input. On onboarding confirmation, Website must bind the authenticated active owner and draft business to the exact M2 tenant, validate the stored draft revision, and write the confirmed pair through the shared policy writer using the expected M2 revision. Create the profile first if required. Commit the policy write and the onboarding confirmation marker atomically. An idempotent replay of that confirmation returns its recorded result. If operational settings changed, return a revision conflict for explicit reconciliation. Resume of an unconfirmed draft can still show its form values. After confirmation, read and edit live policy only through M2. Preserve the submitted draft snapshot for history.

For previously confirmed drafts, reconcile tenant bindings and both revisions before copying any values. Populate missing fields from confirmed input with administrator approval. Preserve explicit operational values, including zero. Route disagreements for review. Unconfirmed form defaults do not qualify as migration data. Account entitlement, pilot approval and publication remain independent decisions.

## Verification and M4

Rebuild the disposable stack with `local/practitioner-schedules/prepare.mjs` and run the six Auth/PostgREST suites in workflow order. The booking-window suite covers the real database clock and fixes time only inside the guarded disposable database for reproducible boundary tests. The synthetic Playground uses its existing demo clock.

At appointment commit, M4 must verify the tenant, caller and entitlement where required, re-read current Service, Location and tenant policy, and evaluate the submitted absolute start with a fresh database clock inside the transaction. Coordinate conflicting configuration or occupancy changes with transaction isolation or locks and retry from a fresh snapshot on conflict. Recheck practitioner eligibility, occupancy, exceptions and both inclusive bounds before writing. A previously returned slot or policy snapshot provides no commit authority.
