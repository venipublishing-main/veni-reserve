# M3 availability engine acceptance

23 November 2026. Independent engineering and security review requested. Tested implementation `480ba2c9f7d83db142ccf8322c48c99d6756bc89`, stacked on M3.9 `ec1e2232f35be043fb90b9a8d6583704ffb6606d`. The report commit adds evidence only. [Draft PR #47](https://github.com/venipublishing-main/veni-reserve/pull/47)

| Decision | Engineering finding |
| --- | --- |
| A · Local engine · **PASS** | Canonical fixtures produce repeatable starts, reasons and assignments. Fresh OAuth reads change after committed edits or revocation. All 720 historical demo lists and assignments match. |
| B · M4 local development · **CONDITIONAL PASS** | The fresh absolute-start decision and buffered bounds suffice to begin local Appointment implementation. Transactional assignment, source completeness and large-roster performance require M4/integration work. |
| C · Hosted/public release · **FAIL** | The Appointment occupancy feed and writer, operational grid, Website migration adoption, approved client and Account publication authority remain outstanding. Enabled calendar, Location or Resource policies need operational sources. |

The Ledger's M3 gate is repeatable canonical-fixture availability, explanation and independence from UI state. VR-109 separates hour scopes, VR-112 covers buffers, VR-115/135 define capacity consumption and VR-124 permits adjacency. The Decision Register records the separate synthetic demo and hosted release decisions. [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [Architecture Decision Register](https://docs.google.com/document/d/1PJb19Gw-DSyJxUWBzVf0L0GXkSZe6vKQkisdn-Kpq8Q/edit)

## Traceability and operational source inventory

The genuine RPC suites are in `local/practitioner-schedules/`; evaluator and adapter specs are in `tests/`. Website owns the deployment ledger. “Persisted” below means verified in the reconstructed database.

| Slice and implementation | Authority and security boundary | Evidence | Connection, failure and remaining owner |
| --- | --- | --- | --- |
| [M3.1 · #38](../../app/features/booking/availability.ts) | Pure `practitionerDay` over supplied verified data. Per-period grid anchored to shift opening. | Evaluator specs, demo parity, Playground spans | Implemented. Grid interval comes from trusted server configuration; Reserve must provision it before release. Invalid/missing policy closes the day. |
| [M3.2 · #39](practitioner-schedules.md) | Tenant/M2 Staff recurring schedule, pinned timezone, revision and attributed journal. Owner/Admin write, Reception reads, own-only Staff denied. | `accept.mjs`, practitioner-schedule-reader | Persisted. Empty week grants no starts. Staff identity is independent of user identity. |
| [M3.3 · #40](dated-availability-exceptions.md) | Revisioned negative exceptions for tenant Staff or Location. Scoped writer and reader. | `exceptions.mjs`, dated-availability | Persisted. Current active exceptions subtract from full buffered coverage. Prior/cancelled revisions survive. |
| [M3.4 · #41](effective-service-day.md) | M2 Staff, Service, Location and three enabled links under restricted executor/RLS. Staff–Service independently overrides duration/buffers. | `service-day.mjs`, revalidation | Persisted. Foreign subjects denied, known ineligible combinations explained. Publication requires Account. |
| [M3.5 · #42](no-preference-day.md) | Authorised roster, M2 sort order, participation and UUID tie-break. One stable SQL snapshot. | `no-preference.mjs`, no-preference.test | Persisted discovery. Provisional winner; cost grows with roster and practitioner dates. |
| [M3.6 · #43](extra-availability.md) | Positive Staff exception using same tenant journal. Grid follows creation timezone. | `extra-availability.mjs`, extra-availability.test | Persisted. Grants working coverage, subject to eligibility, absences, closures, bounds and capacity. |
| [M3.7 · #44](booking-window.md) | M2 tenant defaults, independent Service overrides, Location timezone, DB clock. Settings write and availability read permissions differ. | `booking-window.mjs`, fresh-clock revalidation | Persisted. Missing effective bound yields `invalid_configuration`. Website must reconcile confirmed onboarding input into M2. |
| [M3.8 · #45](occupancy.md), Appointment occupancy | M4 must read committed lifecycle and historical assigned practitioner/occupied bounds for the tenant. Resolver verifies identity, freshness and coverage. | occupancy.test, genuine RPC with fixture occupancy | **Synthetic source only.** Explicitly unconnected today. Enabled but unhealthy blocks the affected practitioner. M4 owns canonical reader and collision prevention. |
| M3.8, external calendar | Server-owned connection registry scoped to tenant/Staff. | occupancy.test, cross-zone aggregate | **Synthetic only.** Configured stale/incomplete/unavailable reads fail closed. Calendar integration owner must supply connection policy, accepted age and reconciliation. |
| [M3.9 · #46](location-resource-constraints.md), Location hours | Verified plan, Sunday-first local week, full buffered containment. M3.3 closures remain independently authoritative. | location-constraints.test, service-day | **Synthetic only.** Disabled removes this restriction, configured empty day is closed, missing/unhealthy configured hours deny. Reserve/Website must adopt a scoped policy source. |
| M3.9, Location capacity | Explicit single-capacity Location and half-open allocations. | location-constraints.test, service-day | **Synthetic only.** Enabled unknown/busy blocks affected staff. M4 must supply committed allocations. |
| M3.9, Resource requirements/allocations | Exact tenant/Service/Location requirements, fixed or per-Staff assignment. | location-constraints.test, no-preference, revalidation | **Synthetic only.** Unknown plan blocks all, missing/foreign/unhealthy requirement blocks its candidates. Resource domain and M4 own bindings/allocations. Pools and capacity-N remain deferred. |

## Request traces

**NAMED.** The server sends the Reserve user's bearer, tenant, Service, Location, practitioner, practitioner-local date and mode to `reserve_read_service_day`. SQL verifies approved OAuth client, matching live session/user and current consent, enabled tenant, active membership and `availability.read_all` or `availability.manage_all`. It checks lifecycle, online status, named visibility, all three M2 links and the Staff–Service veto. It resolves effective duration/buffers, booking window, pinned schedule zone, recurring periods and positive/negative revisions in one statement. The server verifies identities and rules, loads padded Staff occupancy, and supplies its trusted grid to the day evaluator. A verified Location/Resource plan constrains the resulting occupied span. The facade converts the absolute minute to the verified practitioner zone, checks the date and requires the accepted instant to equal the proposal. [Named reader](../../app/lib/practitioner-schedule.server.ts) · [Revalidation](../../app/lib/revalidate-availability.server.ts)

**NO_PREFERENCE.** The input identifies the Location-local date. The aggregate RPC applies the same access checks before discovery, resolves the Location day, finds Staff–Service links, then uses the effective Service-day projection for each eligible practitioner and required practitioner-local date. The server verifies cardinality, unique identities, consistency of policy/rules and complete local dates. It uses one padded occupancy snapshot per practitioner and one Location/Resource plan per date, resolving each shared Resource once. The union of valid grids is deduplicated by absolute instant. Lowest available M2 sort order, then lowest Staff UUID, wins. The facade returns just the winner and bounds or one rejection. [Aggregate reader](../../app/lib/no-preference.server.ts) · [Occupancy](../../app/lib/occupancy.server.ts) · [Constraints](../../app/lib/location-constraints.server.ts)

The facade requires explicit occupancy, constraints and grid wiring. Missing wiring returns a closed decision. Older listing readers default to the intentionally unconnected registries. **Before enabling any real source**, replace these defaults at every operational call site with complete authoritative discovery and exercise an enabled-but-unreachable source. Only verified absence may remove a restriction. A miswired server that explicitly reports a complete empty registry cannot be detected from its response.

## Decision reasons and precedence

| Stage in decision order within its layer | Stable machine reasons |
| --- | --- |
| Input and access | A fractional/sub-minute or unsupported absolute timestamp yields `invalid_local_time`. Denied/malformed RPC, unexpected selection, failed transport or missing mandatory wiring yields facade `availability_unavailable`. |
| Named structural rules | `service_inactive`, `practitioner_inactive`, `location_inactive`, `service_offline`, `practitioner_offline`, mode gate `practitioner_hidden` / `no_preference_disabled`, `staff_service_unavailable`, `staff_location_unavailable`, `service_location_unavailable`, then `staff_service_offline`. Aggregate discovery filters these subjects. |
| Day input/wall time | `invalid_configuration` for unresolved policy, invalid grid or rules. `invalid_local_time` for unresolvable start or wrong date. |
| Coverage, grid, elapsed time | `outside_staff_hours` if duration and both buffers do not fit, then `off_grid`. Explicit evaluator Location periods can yield `outside_location_hours`. An unresolvable endpoint or elapsed-duration mismatch at a transition yields `invalid_local_time`. |
| Booking window and negatives | `inside_notice_period`, `beyond_horizon`, `practitioner_absent`, `location_closed`, in order. Earliest and latest permitted starts are inclusive. |
| Staff occupancy | `occupancy_unavailable` before `busy`. A healthy empty snapshot and verified absence of a binding have distinct provenance. |
| Operational Location/Resource constraints | After individual acceptance, `constraints_unavailable` for unverified plan/range, `location_hours_unavailable` or `outside_location_hours`, `location_capacity_unavailable` or `location_capacity_busy`, then `resource_unavailable` before `resource_busy`. |
| Aggregate | Outside requested day gives `invalid_local_time`; empty roster gives `no_eligible_practitioners`. A healthy alternative wins. On all-candidate failure the common reason passes through, mixed reasons give `candidates_unavailable`, any occupancy-source failure takes precedence, and no working coverage refines unanimous `outside_staff_hours` to `no_working_availability`. |

Half-open occupancy permits exact adjacency. Readers must include intersecting spans beginning before the requested range. A Service or before/after buffer crossing practitioner-local midnight fails containment with `outside_staff_hours`. An end exactly at midnight can fit a period closing at 1440 if the endpoints resolve uniquely. Both representations of an ambiguous practitioner minute are declined. An unambiguous practitioner can cover two absolute instants with the same Location display label. An unresolvable Location boundary fails the aggregate read. Restrict a daytime pilot to same-practitioner-day Services. Overnight support requires adjacent-day schedule/exception reads, continuous absolute coverage and tests of anchors, both DST transitions, buffer overlaps and transaction-time rechecks.

## Unified scenario and security evidence

| Scenario | Automated evidence |
| --- | --- |
| Split shifts/lunch, different Services, Locations, rules and overrides | `revalidation.mjs` checks lunch, wrong Service/Location, service end and both occupied bounds. `service-day.mjs` tests each pair and Staff override. |
| Dated absences, Location closures, extra hours | `exceptions.mjs`, `extra-availability.mjs` and evaluator specs cover full/partial dates, pinned positive coverage, cancellation and negative precedence. |
| Different practitioner and Location timezones, spring and fall DST | `no-preference.mjs` verifies 23/25-hour dates and both absolute fold starts. Dated/positive suites reject unresolved civil grants. |
| Notice/horizon and changing configuration | `booking-window.mjs` tests exact bounds, fractional DB time, skipped/repeated midnight, stale M2 revisions. `revalidation.mjs` changes committed duration, clock and closure under the same proposal. |
| Multiple eligible Staff, busy alternative, shared Location, required and independent Resources | Genuine no-preference/service-day suites plus occupancy/Location constraint specs verify conflict, assignment and deduplicated source reads. |
| Unhealthy, malformed, foreign, prior-day and adjacent data | Occupancy/constraint specs test binding and response scope, coverage, timestamps, incomplete sources and exact half-open intervals. No-preference spec rejects malformed dates, counts and differing policy. |
| Repeatability, independent ordering, output privacy | Fresh facade tests reverse candidate, Resource and busy-span order and assert exact minimal decisions. A healthy alternative remains selectable. Upstream error text, failed Staff IDs and private Resource identifiers remain internal. |
| Current authorisation | Genuine loopback OAuth/PostgREST denies Website-only and unapproved client tokens, unrelated users, foreign tenants/subjects, revoked membership/session/consent. Reception can read permitted operations. Own-only Staff cannot discover an all-Staff roster or act as a practitioner. |
| Demo compatibility | Historical harness compares all 30 dates × 3 Services × 4 selections × 2 clocks, including ordered Staff assignments. |

The non-login schedule executor uses limited column grants and RLS. Authenticated callers receive explicit invoker RPC grants. The fixture's administrative credential stays inside the guarded loopback harness. The production booking gate's loader and action return 503. The new facade is server-only, has no route, and whitelists projected RPC arguments. Client-supplied hours, roster, policy, Resource configuration and occupancy have no path into authority. Built artifact/route checks and genuine token tests cover different layers. [Routes](../../app/routes.ts) · [Booking gate](../../app/routes/booking-gate.tsx) · [Workflow](../../.github/workflows/ci.yml)

## Migration and compatibility

Website foundation `aac1382f41dfb1e7bb8bf11d5ee1f74a6700d274`. Two Account migrations (legacy foundation normalised locally to 20260903070000, then 20260903071048), followed by nine 20261117 M2 migrations: tenant core, roles/audit, RLS, business settings, bootstrap, private theme, Locations, Services, Staff/eligibility. The six M3 versions in order are 20261121093212, 20261121100232, 20261121110943, 20261122021851, 20261122024248 and 20261122105114. Preparation detects duplicate versions before copying. M3.8–M3.10 add no migration or business-specific schema. Website must reconcile each candidate once in the canonical ledger and bind the exact environment's registered Reserve client. An unbound predicate denies access. [Replay preparation](../../local/practitioner-schedules/prepare.mjs)

**Populated upgrade rehearsal, local only.** A separate disposable stack stopped at M3.5. Through real OAuth, the negative writer created two revisions of the same absence. After applying the pending M3.6 and M3.7 candidates locally, both rows matched their pre-upgrade JSON in every original column, including actor and interval. Both acquired `effect=unavailable`, and the original writer appended revision 3 cancellation. The positive-exception suite verifies append-only amendments and terminal cancellation. The booking-window suite verifies existing profile RPC compatibility and shared M2 revision conflicts.

PR #37 remains separate. On confirmation Website must verify active owner and exact business-to-M2-tenant binding, compare draft and profile revisions, and atomically write the confirmed notice/horizon using the M2 policy writer with an idempotent confirmation marker. A conflict requires reconciliation. Operational policy thereafter reads M2. Account owns publish entitlement, pilot approval, expiry and revocation.

## M3 → M4 interface handover

1. Accept a tenant, Service, Location, date scope, selection and proposed UTC epoch milliseconds at whole-minute precision. NAMED includes a Staff ID and practitioner-local date. NO_PREFERENCE takes a Location-local date and discovers its roster server-side.
2. Call `revalidateAvailability(proposal, authority)` with the caller-token RPC transports, trusted grid resolver and explicit registries. Success contains `ok, staffId, start, serviceEnd, occupiedStart, occupiedEnd`; duration and both buffers can be derived exactly from the bounds. Failure contains `ok:false, reason`. The private day readers also provide listing and operator diagnostics. The returned assignment is provisional.
3. For a create or move, reauthorise actor and tenant, apply publication entitlement where required, and re-read the catalogue, three relationships, booking policy, fresh DB clock, grid, schedules, exceptions and all consumed subjects. Resolve complete, scope-bound external inputs within an explicitly approved staleness window. Network reads alone cannot guarantee atomic external-calendar exclusion.
4. Lock consumed subjects in a deterministic order or enforce half-open exclusion constraints across Staff, single-capacity Location and every required Resource. Recheck revisions, eligibility, policy and overlaps against committed rows inside the transaction. Re-evaluate No Preference alternatives under the same rules. Retry serialization conflicts from fresh state; reject if no candidate survives.
5. The canonical Appointment reader must use historical assignments and buffered bounds. SCHEDULED, CHECKED_IN and IN_PROGRESS consume capacity. CANCELLED releases it. COMPLETED/NO_SHOW remain historical. A future hold needs a separate expiry policy. Snapshot Service/Location/Staff, effective duration/buffers, absolute bounds, relevant timezones, policy/revisions, resources and actor.
6. Commit the Appointment and all allocations atomically with idempotency. Moves coordinate old/new subjects and exclude only the moved record. A failed move retains the original. Cancellation releases all capacity in one transaction with preserved history.
7. Before real bookings, exercise concurrent commit/move/cancel, config changes, duplicate requests, publication revocation and real source outages. Verify scale and same-day Service scope on separately approved staging. The fresh M3 read alone grants no reservation.

## Reproduction and verification

Use Node 24, locked dependencies, Docker, a pinned Website checkout and a new local stack directory. Run scheduling tests and the benchmark sequentially because each owns a disposable OAuth client and clock.

```sh
pnpm install --frozen-lockfile
node local/practitioner-schedules/prepare.mjs /path/to/website /path/to/new-stack
SUPABASE_EXPERIMENTAL_STACK=0 pnpm exec supabase start --workdir /path/to/new-stack -x realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor
node local/practitioner-schedules/acceptance.mjs /path/to/new-stack
node local/practitioner-schedules/benchmark.mjs /path/to/new-stack
pnpm exec supabase db advisors --local --workdir /path/to/new-stack --type security --level warn --fail-on error
pnpm exec supabase stop --workdir /path/to/new-stack --no-backup
node local/practitioner-schedules/demo-parity.mjs
```

Local verification passed 682 application tests, three shared Account tests, 80 genuine scheduling tests (15 recurring, 12 negative exceptions, 18 Service-day, 11 aggregate, 11 positive exceptions, nine booking-window, four fresh revalidation), typecheck, lint, production build, 720 parity comparisons and shared-stack security advisors with zero findings. A separate standalone project used scratch-only local port substitutions and an Auth readiness wait. It passed 718 pgTAP assertions, five concurrency checks and 808 genuine Auth/security assertions. Independent CI uses the committed standalone harness. [Implementation CI](https://github.com/venipublishing-main/veni-reserve/actions/runs/45117093337)

**Separate browser acceptance.** A headless Microsoft Edge session exercised the built Playground with a synthetic Pretoria business and fixed clock. No Preference booked 09:00, Reception moved the booking to 10:00 and cancelled it. The 10:15 service overlap was denied; 10:30 required explicit buffer confirmation. Zero uncaught page errors. The fresh server facade is exercised through local RPCs. [Measured performance and SQL plan](m3-performance.md)
