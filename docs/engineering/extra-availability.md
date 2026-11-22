# Practitioner extra availability (M3.6)

An authorised manager can open a dated practitioner session without changing the weekly schedule. The existing availability, service-day and No Preference readers consume the same committed revisions.

## Write and read contract

`reserve_save_extra_availability(target uuid, entry uuid, practitioner uuid, on_date date, opens integer, closes integer, expected integer, cancel boolean)` accepts the user's Reserve token. Supply a caller-generated entry UUID and expected revision 0 to create. Pass both minutes as null for all day, or integers satisfying `0 <= opens < closes <= 1440`. Partial periods use the practitioner's schedule timezone at creation. All-day entries use that same zone's successive local midnights.

An edit retains the entry's tenant, practitioner, date, effect and timezone. Submit the last committed revision. To cancel, send both endpoints as null and `cancel=true`. Cancellation appends a terminal revision retaining the window. A successful call returns `exception_id`, `revision` and `cancelled`. Conflicting submissions get HTTP 409. Invalid endpoints or subject changes get HTTP 400. Unknown or foreign subjects and unauthorised callers get HTTP 403.

The M3.3 private history gains the `effect` column. Existing rows default to `unavailable`. The historical `blocked` column holds the half-open instant range for either effect. Positive entries require a Staff subject. Both writers use the same append, optimistic revision and actor-attribution logic under the restricted executor. The M3.3 negative RPC keeps its signature and its cancellation semantics. Each writer enforces the original effect for an entry ID.

The M3.3 day projection adds `extra_periods`. The existing `exclusions` array contains only active negatives. Each positive row carries its exception ID and revision, Staff ID, null Location ID, pinned local date and timezone, civil minute bounds, and absolute start/end in epoch milliseconds. In the projection, all-day bounds are 0 and 1440. An earlier M3.3–M3.5 producer may omit the array, which means no extra coverage. The server takes positive grants exclusively from the scoped RPC response. M3.4 and M3.5 reuse this projection in their existing single-snapshot reads.

## Precedence, coverage and start grids

1. M3.4 checks the three M2 eligibility links, entity states, online rules and booking mode before evaluating a service day. A hidden No Preference participant still needs all the links.
2. Working coverage is the union of recurring Staff periods and live practitioner extras. The service and both buffers may cross an exactly adjacent boundary. A one-minute gap interrupts coverage.
3. Each recurring period retains its established grid. Each extra opens a separate grid at its own first civil minute, using the configured interval. A grid contributes starts only inside its source period. Duplicate starts occupy one position in the result. For example, a 09:00 shift on a 20-minute grid keeps 09:00 and 09:20 when an earlier opening contributes 08:25 and 08:45.
4. Location working hours, resolvable local times, notice and horizon retain their M3 checks. For otherwise eligible starts, an intersecting practitioner absence wins over a location closure, followed by supplied busy occupancy. Occupancy is half-open. Cancelling a positive or negative entry recomputes the result from all remaining rules.
5. M3.5 combines unique absolute starts and chooses the available Staff Member with lowest sort order, then UUID. A practitioner with a closed recurring day can win through an authorised extra.

## Timezones and limits

The positive writer requires exactly one instant for each local endpoint. Missing or repeated partial endpoints, or ambiguous or missing all-day boundary midnights, reject the entire write. New York full-day windows therefore span 23 and 25 elapsed hours on the ordinary spring and autumn transition days. A repeated or missing practitioner start and an occupied interval crossing a clock change retain M3.1's conservative handling.

The stored instant range and the creation-zone grid both matter when a practitioner gains a pinned recurring schedule later or the business timezone changes. The evaluator checks the civil endpoints against the stored instants, clips positive coverage to the practitioner day and retains the original grid phase across midnight. The negative writer keeps its separate conservative widening rule. The M3 day evaluator continues to bound occupied intervals to one practitioner-local date. Projection cost can grow with the number of cross-zone exceptions. Production-scale latency remains unmeasured.

## Website adoption and verification

Website owns reconciliation of `20261122024248_reserve_extra_availability.sql` after M3.5. The candidate reuses the existing approved-client, live-session, current-consent, tenant-membership, capability, immutable-history and RLS protections. Owner/Admin can manage extras, Reception can read, and own-only Staff cannot edit or enumerate all Staff availability. PR #37 and Account publishing entitlements remain independent.

On the [disposable M3 stack](./practitioner-schedules.md), run `node local/practitioner-schedules/extra-availability.mjs /path/to/fresh-stack` after the earlier suites. The fixture uses genuine Auth/PostgREST and synthetic operational records. The [M3.5 reader contract](./no-preference-day.md) covers provisional assignments. Appointment commitment remains with M4.
