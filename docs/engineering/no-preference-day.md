# No Preference availability (M3.5)

For one tenant, service, location and **location-local date**, call `public.reserve_read_no_preference_day(target uuid, service uuid, location uuid, on_date date)` using the caller's Reserve OAuth token. The only roster input is the M2 catalogue in the database. A hidden practitioner can qualify through explicit No Preference participation.

## Database projection

The stable RPC takes one PostgreSQL statement snapshot. An enabled Staff–Service link narrows discovery. The [M3.4 service-day reader](./effective-service-day.md) decides eligibility for every discovered practitioner and resolves duration, both buffers, the pinned schedule timezone, recurring periods and dated exceptions. It enforces the other two links, lifecycle, mode and online-booking vetoes. A location override takes precedence over the business timezone for the requested date.

The response contains `tenant_id`, `service_id`, `location_id`, `date`, `timezone`, the half-open day bounds `start` and `end` in epoch milliseconds, `candidate_count`, and `candidates`. Each candidate has its canonical `staff_id`, M2 `sort_order`, pinned `timezone` and M3.4 `days` projections. An authorised request for an ineligible service or location yields an empty roster. Unknown or foreign catalogue identities and unauthorised sessions receive HTTP 403.

The database finds every practitioner-local calendar date represented by a minute of the requested location day. It computes that coverage once per distinct practitioner timezone. The M3.4 projection for the requested calendar date is reused when applicable. Other dates are resolved inside the same query. Network transport makes one RPC call, irrespective of the roster size.

## Server evaluation

`readNoPreferenceDay(read, query, contextFor)` verifies the returned identities, location-day bounds, candidate count and uniqueness, sort order, complete local-date coverage and M3.4 projection data. A practitioner’s revision, timezone and effective rules must agree across their dates. Inconsistent data fails the read before results are offered. None of these projections is public.

The server's `contextFor({staffId, date, timezone})` supplies the remaining M3.4 context for that practitioner and date, including the grid interval. After eligibility checks, the [occupancy registry](./occupancy.md) supplies each practitioner’s busy time. Each candidate uses the same [database booking window](./booking-window.md) for this Service and Location. The [constraint registry](./location-resource-constraints.md) resolves Location hours and shared capacity once for the eligible roster. The shared `practitionerDay` evaluator retains each shift's grid anchor and checks the full duration plus both buffers.

- `list()` returns ascending `{start, staffId}` entries. Each absolute start instant appears once.
- `check(start)` accepts UTC epoch milliseconds at minute precision. It uses the same provisional selection policy as listing. Authorised internal callers receive individual candidate decisions in stable order.
- The V1 policy takes the lowest M2 sort order among the practitioners available at that instant, then the lowest Staff UUID. Selection can be replaced independently of the individual day evaluations.
- An empty roster gives `no_eligible_practitioners`. An eligible roster with no recurring hours on the location date gives `no_working_availability` when the candidates are outside working hours. A common M3 rejection such as `busy` or `location_closed` passes through. Mixed reasons give `candidates_unavailable` with the reason for each staff ID. Inputs outside the location day or off minute precision give `invalid_local_time`.

A New York fall-back day can offer **two** 01:30 starts when the underlying practitioners have unambiguous availability at both absolute instants. A practitioner whose own wall time is ambiguous or whose occupied interval crosses a clock transition still follows M3.1's conservative rule. A location date with a missing or repeated boundary midnight is rejected. The reader also rejects sub-minute historical offsets or inconsistent day boundaries across the database and runtime timezone libraries.

## Website adoption and limits

Website owns reconciliation of `20261122021851_reserve_no_preference_day.sql` after M3.4. The candidate adds one authenticated invoker RPC, its private implementation and column-level read access to Staff sort order for the existing restricted executor. It reuses the M3.2 client approval, live session, consent and tenant-capability checks and existing RLS policies. Reception can read. Own-only Staff cannot enumerate the roster. PR #37 and publication entitlements remain independent.

Cost grows with the number of linked practitioners and the number of distinct schedule timezones. The acceptance fixtures establish functional behaviour. Production roster-size and latency targets still need measurement. Each result is provisional. M4 must revalidate availability and choose the practitioner under transaction-safe appointment commitment.

Run `node local/practitioner-schedules/no-preference.mjs /path/to/fresh-stack` after the three earlier scheduling suites on the [disposable stack](./practitioner-schedules.md). The fixture exercises the real PostgREST RPC with synthetic tenants and real Reserve OAuth sessions.
