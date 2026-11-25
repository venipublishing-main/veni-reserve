# M6.3 operational Calendar

This candidate stacks on Reserve #58 at `4acf8ac5b2f00750f8af5072e0dd432533025519` and Website #45 at `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The Master Product Ledger, section 17 and decisions VR-227â€“229, specify Day, Week and Agenda. Month is deferred. Day groups service starts by practitioner on a half-hour business-time axis. Week shows seven dated columns or sections. Agenda lists the seven-day range in chronological order. Continued service is labelled in subsequent occupied half-hours. A cross-midnight visit keeps its original service times. Refresh and visibility revalidation retire prior data while a request is pending.

## Staff-link recovery and lifecycle

Version 34 requires keyed creation for every new assignment. The description below records the version-33 baseline. [Forward migration and manager reverification](m6-4-staff-link-review.md)

Use the tenant workspace `staff-link` resource with the existing subject and write-origin protections. To establish a recoverable assignment, PUT the existing staff and member identifiers, `revoke_link: false`, `expected_link: null`, and a caller-generated UUID `creation_key`. Reuse the same key after an uncertain result. GET accepts the exact `staff` and `member_user` pair. Include the original `creation_key` to reconcile a particular creation by this manager. A matching live assignment returns only its ID. A missing or retired assignment returns a null ID. GET without the key lets another authorized manager retrieve the current pair. Revocation uses the existing PUT with the recovered `expected_link` and `revoke_link: true`. A stale or repeated revocation returns 409. The legacy creation operation still supports callers from version 31.

| Transition | Effect on own-scope access | Evidence and recovery |
| --- | --- | --- |
| Inactive Staff or suspended membership | Paused immediately on database reads | Reactivation resumes the same unwithdrawn assignment. Managers can still retire it during the pause. |
| Archived Staff or revoked membership | Ends the assignment at the source transition | Database records withdrawal time and source. Reinstatement requires a newly established assignment. |
| Explicit manager revocation or practitioner reassignment | Old ID loses authority | Evidence retains both actors and times. A manager explicitly establishes a new ID. |
| Upgrade from version 31 | Previously open assignments require verification | Version 31 lacks evidence of intervening withdrawals. Version 32 retains their original rows and marks them `upgrade_reverification`. Managers must re-establish verified pairs. |

Membership or Staff terminal transitions and assignment insertion serialize on a private per-tenant fence. A creation key is unique per tenant and establishing actor, including retired rows. Account continues to supply the live subject and approved Reserve session. The Staff identity belongs to the tenant independently of its optional user assignment.

## Read contract and disclosure

`GET /api/workspace/tenants/{tenant}/calendar` invokes `public.reserve_calendar_page` with the caller's token. Each query checks current Account admission, active business, active membership and `tenant.read`. The database resolves the tenant timezone, exact local midnights and current verified Staff relationship. Its fixed-path reader has column grants and RLS. The Worker projects an allowlist and sends private, uncached responses.

| Calendar capability | Appointment capability | Authorized appointment details |
| --- | --- | --- |
| All | All | Tenant-wide |
| Own | All or own | Linked Staff only |
| All | Own | Linked Staff only |
| Missing either family | Any remaining capabilities | Restricted |
| Own scope with a missing or inactive relationship | Any | Restricted |

Customer disclosure is independent. `customers.read_all` permits the given name on visible visits. `customers.read_assigned` permits it only on the linked practitioner's visits. Other roles receive no customer field. The projection includes the appointment ID, revision, service times, service label, Staff and Location filter identities and snapshots, lifecycle state and confirmation state. Contact information, booking answers and clinical data are outside the reader's grants.

The RPC accepts exactly one or seven local dates beginning at the selected date. It intersects half-open service intervals with the range, using the canonical maximum service duration of seven days to bound lookback. DST folds use the earliest local midnight. A skipped date has coincident boundaries. The query reads at most 26 ordered candidate rows for a 25-item page and sentinel. Rows scanned depend on overlap and filter selectivity. Pagination uses start instant and appointment ID. A cursor context includes tenant, subject, active assignment, effective capabilities, timezone, range and filters. A mismatched cursor requires a first-page refresh. The fingerprint provides consistency. Authorization is evaluated independently on every read.

Filter choices come from authorized visits on the displayed page and the current selection. Direct filter requests must satisfy the same tenant and own-scope rules. Week and Day include only the current page, with paging controls on dense schedules. Grid gaps convey no booking eligibility. Calendar uses canonical service intervals independently of preparation, occupancy and availability. All controls are read-only.

## Migration inventory and verification

Website owns canonical adoption. The historical rehearsal verifies the 30-version integrated ledger, then applies the accepted Today migration to populated data. Clean and browser jobs verify the same 30 before installing candidates in order.

| Version | Candidate | Resulting count |
| --- | --- | ---: |
| 20261125063000 | Accepted Today and original Staff relationship | 31 |
| 20261125124957 | Staff-link lifecycle, exact assignment recovery, administrative fence | 32 |
| 20261125130104 | Bounded Calendar projection and authenticated wrapper | 33 |

On Windows the synthetic populated version-31 rehearsal preserved 83 relations, 168 functions and their owners, 398 execution privileges, 188 policies, 82 relation-grant records, 4,208 column grants and 40 pre-existing role memberships. It compares row counts and digests, function definitions, policy expressions, ACLs and grantability. PostgreSQL added its two role-creator memberships for `postgres`, granted by `supabase_admin` with ADMIN true, INHERIT false and SET false. Canonical Account admission and the historical disconnection rehearsal retain their own coverage. Local rehearsal and regression commands live in the six-job workflow. [CI workflow](../../.github/workflows/ci.yml)

## Browser evidence

The synthetic Edge journey exercises the Today and Calendar routes, checks keyboard focus and viewport fit, filters the visible service rows, delays older reads across navigation and restores a temporarily unavailable RPC. The workspace job also retains its Chromium screenshots for each commit. [Desktop Day](evidence/m6-3/calendar-desktop.png) · [Tablet Week](evidence/m6-3/calendar-tablet.png) · [Mobile Agenda](evidence/m6-3/calendar-mobile.png)

## Measurements

Windows loopback Auth/PostgREST, two warm-ups and twenty timed observations per scenario. The small practice has four visits. The dense practice has 194 visible visits on the selected day and 314 across the week, split across two practitioners and two locations. Both practitioners have equal start times. Payload sizes are HTTP body bytes. Measurements are specific to this machine.

| Read | Rows | Bytes | p50 ms | p95 ms |
| --- | ---: | ---: | ---: | ---: |
| Small day | 4 | 1,666 | 39.83 | 47.75 |
| Small week | 4 | 1,756 | 42.36 | 48.19 |
| All, day | 25 | 9,254 | 41.32 | 57.59 |
| All, week | 25 | 9,344 | 42.32 | 54.33 |
| All, week next page | 25 | 9,346 | 40.37 | 55.00 |
| Own, day | 25 | 9,194 | 103.93 | 132.11 |
| Own, week | 25 | 9,284 | 87.13 | 112.95 |
| Own, day next page | 25 | 9,192 | 96.64 | 127.30 |
| Week, Location filter | 25 | 9,284 | 55.02 | 121.23 |
| Week, practitioner filter | 25 | 9,284 | 51.26 | 93.57 |

The authenticated week RPC plan took 77.72 ms with 3,979 shared buffer hits. Separate ordered candidate scans used the tenant, Staff and Location agenda indexes, returned 26 rows each and took 0.12â€“0.13 ms. CI prints both the full authenticated plan and isolated range plans. The accepted M6.2 CI reference remains 194 visits, 25 rows, 23.47 ms p50 and 24.22 ms p95 for Today.

## Review boundary

Retain the original No Preference latency and same-tenant write contention gates, manual assistive-technology assessment, Website migration adoption, production Account integration and VVB approval. Existing evidence includes the Windows 400 ms reader timeout, a stale fixture key following a database-only reset, a browser selector timeout during M6.2 development, and 57 standalone informational advisor findings. These release items have independent acceptance criteria. [Historical engineering record](m6-today-agenda.md)

After independent review, the next bounded slice should be an authorized read-only appointment detail view with explicit field permissions and service, confirmation and lifecycle history. Any subsequent mutation should use the existing M4 lifecycle engine and revision checks.
