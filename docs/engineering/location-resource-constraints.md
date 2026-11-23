# Location and Resource constraints (M3.9)

The named and No Preference readers obtain their tenant, Service, Location, effective Location timezone and evaluation time from the authorised M2/M3 projection. The server-only constraint registry describes the operational constraints enabled for that combination. The reader context now supplies the start-grid interval. Supply adapters as server dependencies. The HTTP RPC signatures remain unchanged.

## Existing authority and deferred persistence

| Domain | Authority in this slice |
| --- | --- |
| Business operating hours | PR #37 records a business-wide onboarding schedule. It cannot enable Location hours. |
| Location and practitioner | Persisted M2 identities, active status, Staff–Location, Service–Location and Staff–Service links remain mandatory. M3.2–M3.3 supply pinned practitioner schedules and dated closures. M3.6 extra hours can open practitioner coverage. |
| Location opening hours | The registry returns either an explicit disabled policy or a trusted source of seven Sunday-first lists of opening periods in the effective Location timezone. An empty configured day is closed. |
| Location capacity | Explicit opt-in to a single-capacity busy source. Ordinary Locations, including physical ones, are unrestricted when the registry verifies that the policy is disabled. |
| Resource capacity | Every entry in the Service requirement list is mandatory. Each identifies one fixed Resource or maps each eligible Staff Member to one fixed Resource. Missing assignments and missing readers fail closed for the affected candidate. |

The shipping registry is explicitly unconnected for hours, capacity and Resource requirements. The fixtures exercise the integration boundary with synthetic schedules and busy intervals. This slice introduces no migration. Future Location policy and canonical Resource catalogue, Service requirements and allocations need their own authorised writers and Website ledger review. No fixture is imported by application composition.

## Reading one constraint snapshot

1. The existing RPC checks the approved Reserve OAuth client, live session and consent, enabled tenant, membership and scheduling capability under the restricted executor and RLS. Only structurally eligible tenant/Service/Location/Staff combinations reach the resolver. Reception can read scheduling outcomes. A Staff record remains distinct from an authenticated user.
2. The registry must read a **complete configuration snapshot** as of the requested evaluation instant. It echoes tenant, Service, Location, timezone, absolute range and evaluation time. Only that registry may report absence through null Location policies or an empty requirements list. A failure to enumerate configuration must report failure or throw. A future binding must validate tenant ownership, enabled relationships and assignment membership in canonical data.
3. Each enabled source is bound to the same tenant, Service and Location, its expected kind, private source key and, for a Resource, the required Resource ID. Binding identity is checked before any data read. Each response must independently echo the complete request and identity. It must cover the full interval and meet the source's server-defined maximum age. Age equal to that limit is valid.
4. Named reads request the practitioner's resolvable local-day envelope, including duration and buffers. No Preference requests **one plan per location date**. It extends the absolute location-day envelope by the largest effective before-buffer and duration plus after-buffer in the eligible roster. Each distinct required Resource is read once and shared across all affected candidates. A different verified assignment may still win under the existing sort-order/UUID rule.

| Source state | Effect |
| --- | --- |
| NOT_CONFIGURED | Only verified configuration absence removes that restriction. |
| COMPLETE | Valid local hours or a complete set of absolute busy intervals determines availability. An empty busy set is verified free. |
| STALE | The source reported stale data or exceeded its accepted observation age. |
| INCOMPLETE | The source reported partial data or did not cover the complete requested range. |
| UNAVAILABLE | An enabled adapter is absent, throws, claims it is disabled, or returns malformed data, a future observation, or mismatched identity. |

The last three states block the affected capacity. Private Resource IDs, allocation records, source keys and raw errors stay inside the server. The caller receives availability decisions and provisional Staff assignments.

## Interval and rejection rules

Opening periods are half-open local minute intervals within one civil date. Multiple periods may touch or overlap. Resolve their endpoints with the Location's IANA rules and union absolute coverage. On a clock transition, retain only uniquely resolvable one-minute spans with the expected elapsed duration. Ambiguous or missing minute boundaries cannot grant coverage. Source data with invalid period bounds makes hours unavailable. Cross-midnight Location coverage can be expressed on adjacent dates. M3's practitioner-day limitation and DST protections still apply.

The existing evaluator produces the candidate's complete half-open occupied interval using both buffers. New constraints can only reject a previously acceptable candidate. Location operating hours must contain that entire interval. Location and Resource busy intervals use strict overlap: an end equal to the candidate's start, or a start equal to its end, permits adjacency. A one-millisecond overlap blocks. Adapters must return intersecting events that began before the requested window. The server unions duplicate and overlapping intervals.

Existing eligibility, grid, working time, notice/horizon, practitioner absence, dated Location closure, and practitioner occupancy reasons retain their order. For a candidate passing those checks, evaluate these rules in order:

1. Unverified shared configuration or out-of-scope coverage returns `constraints_unavailable`.
2. Unhealthy Location hours return `location_hours_unavailable`. Verified insufficient opening coverage returns `outside_location_hours`.
3. Unhealthy enabled Location capacity returns `location_capacity_unavailable`. Verified conflicting occupancy returns `location_capacity_busy`.
4. An unresolved assignment or unhealthy required Resource returns `resource_unavailable`. Otherwise any conflicting required Resource returns `resource_busy`. Thus mixed Resource failures produce the same decision regardless of enumeration order.

No Preference retains per-candidate diagnostics. Uniform rejections keep their reason. Mixed failures follow M3.5/M3.8 aggregate rules. A valid independent candidate takes precedence over rejected candidates.

## M4 transaction handover

M4 must reauthorise and re-read Service rules, Staff, Location policies, Resource requirements/fixed assignments, closures, booking bounds and occupancies in the booking transaction. Use the canonical lifecycle predicate for capacity-consuming Appointments and their **historical** assigned subjects, duration and both buffer snapshots. A listed slot and a provisional Staff assignment establish no reservation.

Prevent concurrent collisions for **every** consumed subject. A single-capacity PostgreSQL exclusion constraint on tenant, subject identity and the half-open occupied range is one option. Another is a common deterministic lock order across Staff, capacity-limited Locations and all required Resources, followed by conflict checks under those locks. All booking, move and cancellation paths must follow the same rule. Commit the Appointment and its complete assignment set atomically. If No Preference's provisional winner is unavailable, re-evaluate eligible alternatives under the same rules before confirming the final assignment.

During rescheduling, validate the new Location's hours, timezone, eligibility, capacity and Resource assignments. Lock the old and new subjects together, exclude only the Appointment being moved, and atomically replace its previous consumption. A failed move retains the original booking. Cancellation releases Staff, Location and Resources together while preserving historical assignments. Recheck configuration revisions, reject stale writes and retry from fresh state when required.

Capacity-N and interchangeable Resource pools need explicit quantity, selection, allocation and concurrency rules in the canonical domain. This interface demonstrates fixed single-capacity requirements; it grants no pool selection, allocation write or public booking authority.
