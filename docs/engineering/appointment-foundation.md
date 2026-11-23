# Appointment domain and M4.2 transaction contract

M4.1 is a local persistence and read-only integration slice on accepted M3.10 (`6dd88a07f44a6591c7035f60647f8b06e2724d62`). The only new Data API operation reads Staff occupancy. Disposable fixtures create and change synthetic rows using local database-owner access. The public booking gate, Playground and PR #37 are independent. [Master Product Ledger §14](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [Decision Register](https://docs.google.com/document/d/1PJb19Gw-DSyJxUWBzVf0L0GXkSZe6vKQkisdn-Kpq8Q/edit) · [M3 handover](m3-acceptance.md)

## Records and authority

Website owns reconciliation of the [migration candidate](../../integration/veni-publishing/supabase/migrations/20261123060707_reserve_appointment_foundation.sql) after the M2 ledger and M3.7. It requires PostgreSQL's `btree_gist` extension for UUID equality in the exclusion index. Reconcile the extension and version once in the environment's normal review. M4.1 adds two private relations, three vocabulary types, lifecycle/trigger helpers, and one authenticated read RPC with a restricted private implementation.

| Field group | Contract |
| --- | --- |
| Identity | Immutable Appointment UUID and tenant, stable tenant-unique upper-case booking reference. A reference identifies a record. Self-service access requires separate scoped authentication. |
| Assignment | Composite tenant foreign keys reference the concrete M2 Staff Member, Service and Location. No Preference must have a concrete winner before commit. Staff assignment carries no Auth identity. |
| Actor and source | The revision actor references the canonical unique Membership pair of tenant and User, which identifies its Membership and, through its FK, the Reserve User. The initial journal entry preserves the creator. All M4.1 fixtures use actual tenant members. Future customer/system actors need verified principal attribution before enabling those channels. |
| Booking origin | `PUBLIC_BOOKING`, `ADMIN`, `IMPORT`, `MIGRATION`, `API_INTEGRATION`, `RECURRING_SERIES`. Origin remains immutable. Each revision records its own action source. A classification grants no capability. |
| Effective values | Typed service, practitioner and location display names, practitioner and Location timezones, duration, both buffers, resolved notice/horizon/grid, and nullable committed minor-unit price plus ISO-style currency code. Unknown price and explicitly free are distinguishable. The writer must derive these snapshots from the authoritative catalogue and rules. |
| Absolute time | UTC epoch milliseconds match M3. The service end and occupied `int8range` are stored generated columns derived from the saved start, duration and buffers. The service interval is `[start_ms, service_end_ms)`. The occupied interval is `[start_ms − before, service_end_ms + after)`. Later catalogue edits cannot change either interval. |
| History | A successful insert or update inserts its journal revision in the same transaction. Database timestamps and before/after row snapshots preserve the actor, action source, assignment, values and absolute ranges. Primary key is tenant/Appointment/revision. Changes can label several actions on a move. Ordinary updates cannot mutate the UUID, tenant, reference, origin or creation time. Delete/truncate of Appointments and update/delete/truncate of history are rejected. |
| Future Resources | No canonical allocation authority exists in the accepted base. M4.2 must persist tenant-bound allocation records linked to Appointment ID and revision, with Resource ID, occupied interval, quantity where applicable and historical assignment. Include allocation references in the committed history at that point. An unverified UUID list cannot establish capacity. |

### Lifecycle

The database checks the complete transition graph. A new row starts at revision 1 in `SCHEDULED`. Each update must increment revision by exactly one. A future writer must additionally compare the caller's expected revision in the update predicate.

| Current status | Permitted next status | Consumes Staff capacity |
| --- | --- | --- |
| SCHEDULED | CHECKED_IN, COMPLETED, CANCELLED, NO_SHOW | Yes |
| CHECKED_IN | IN_PROGRESS | Yes |
| IN_PROGRESS | COMPLETED | Yes |
| COMPLETED, CANCELLED, NO_SHOW | Terminal | No |

An active row can receive another kind of revision while its status stays the same. Rescheduling retains identity and appends history. Cancellation appends a status/cancellation event and releases capacity. Terminal rows reject ordinary mutations. The journal vocabulary reserves a correction event. Introducing corrections requires a separate capability, reason, verified actor, prior and corrected values, and an atomic correction procedure.

**Customer confirmation** independently takes `NOT_REQUIRED`, `PENDING`, `CONFIRMED` or `DECLINED`. A declined scheduled booking still consumes capacity. Future payment state belongs to its own domain.

### Customer and Booking Participant boundary

The inspected shared Reserve migration chain has no canonical Customer or Booking Participant identity. Veni Account users, OAuth clients and tenant Staff serve other purposes. M4.1 uses synthetic member-attributed Appointments without participants solely to exercise the private foundation. It creates no customer substitutes.

Before an operational booking, introduce or adopt a tenant-owned Customer ID and Booking Participant association with composite tenant/Appointment and tenant/Customer foreign keys. Resolve the authorised booker and participant roles, enforce required cardinality and prevent duplicate associations inside the same booking transaction. Preserve participant identity across a move; verify access separately for self-service. Customer matching, dependants, booking answers and private participant data require their own domain contracts.

## Capacity, authorisation and the read adapter

The partial GiST exclusion constraint uses tenant equality, Staff equality and overlap of the stored occupied range for exactly the three consuming statuses. This serialises conflicting inserts and also checks updates that move an active interval or change its Staff. Exact adjacency succeeds. PostgreSQL rejects an overlap with SQLSTATE `23P01`. Physical Locations acquire no implicit single-capacity rule. [PostgreSQL range constraints](https://www.postgresql.org/docs/17/rangetypes.html#RANGETYPES-CONSTRAINT)

Both relations have RLS. Neither ordinary API roles nor the service role receive private table read/write or journal privileges. Only the non-login, non-bypass M3 schedule executor receives the four Appointment columns needed for occupancy. Its tenant RLS policy uses the accepted schedule-access predicate. The public invoker RPC delegates to a private definer owned by that restricted executor with a fixed search path. Both the function and the Staff table policy enforce current tenant access. Approved confidential client, live session, current consent, enabled tenant, active membership and read-all/manage-all capability are required. The seeded Owner/Admin and Reception roles can read occupancy; own-only Staff authority requires future verified Staff/User linking. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)

`reserve_read_appointment_occupancy(target, practitioner, from_ms, until_ms)` returns one complete JSON envelope with tenant/Staff, requested bounds, database observation time, count, and ordered overlapping ranges. A span that starts before the range is returned in full. It includes no names, references, Appointment IDs, participant data, statuses, journal or free text. The 14-day maximum covers M3's single-day envelopes with its maximum duration, buffers and cross-zone padding. A wider request fails explicitly. The count and the complete array travel in a single statement and response.

Inject `canonicalAppointmentOccupancy(callerTokenRead, maxAgeMs)` as the occupancy registry for a locally enabled M3 reader or the fresh proposal facade. This configuration enables the canonical Appointment binding and has no configured external calendars. The adapter requires an HTTP 200, exact scope and bounds, matching cardinality, valid intersecting intervals and a DB observation within the configured budget of the booking-policy clock. It uses the earlier timestamp as the conservative M3 freshness watermark. A rejected, malformed, partial, stale or failed read blocks the affected practitioner. The fixture uses a 60-second clock budget; production freshness remains an explicit integration decision. Keep the binding enabled through outages. When external calendars are enabled their authoritative bindings must be composed alongside it. [Adapter](../../app/lib/appointment-occupancy.server.ts) · [M3 source health contract](occupancy.md)

## M4.2 atomic booking commit

1. Establish the verified caller, tenant, operation-specific authority and applicable Account publication entitlement. Bind the actor and channel from trusted session or principal data. Validate the submitted absolute start, date scope, selection and idempotency key.
2. Within one database transaction, claim a unique tenant/actor-or-channel/idempotency-key entry bound to a canonical request fingerprint. A matching completed retry returns its committed result. Reject reuse with different input and coordinate concurrent claims.
3. Resolve the current Service, Staff and Location, all three eligibility links, Resource requirements and assignment(s). Re-read effective duration, price, buffers, trusted grid, schedules, exceptions, Location limits, and booking window against fresh database time.
4. Use M3 fresh revalidation for the proposal. For No Preference, evaluate eligible candidates in M3's deterministic sort-order/UUID order. Require healthy and sufficiently fresh inputs. A prior HTTP read is a provisional observation. Bind configuration revisions and re-evaluate decisions under the transaction's protection.
5. Coordinate every consumed Staff, limited Location and required Resource in one deterministic lock order, or enforce equivalent per-subject database exclusion/allocation constraints. Recheck all conflicts, current rules and source freshness under those protections. The Staff exclusion remains a final database guard. On conflict, reevaluate alternatives or return unavailable; retry serialization failures from fresh state.
6. Resolve the canonical Customer/Booking Participants and verify their tenant integrity, booker authority and required cardinality. Persist the concrete assignment, snapshots, allocations, initial SCHEDULED state, chosen confirmation and derived actor. The Appointment trigger creates initial history in that transaction.
7. Persist participants, the idempotent result and a durable outbox event with stable identity in the same commit. On any error roll back the whole operation. Deliver notifications and any later external synchronisation after commit with idempotent consumers. External provider reads alone cannot provide transactional capacity guarantees.

Production remains gated on the canonical Website migration, environment client and Account integration, Customer/Participant integrity, the authorised atomic writer, Resource allocations where enabled and deployment review. The M3.10 large-roster limitation remains a hard release blocker: aggregate local p95 at 20 Staff was about 3.8 s, 10/14 calls timed out at 50 and 14/14 at 100. M4.1 uses a two-practitioner fixture and preserves the evaluator and database timeout. [M3 benchmark](m3-performance.md)

## Reproduce locally

Use the pinned Website foundation and disposable stack steps in the [M3 acceptance report](m3-acceptance.md). Its preparation script includes this candidate. Run the established M3 suite, then run the following against the same disposable stack. The guarded fixture restores the client predicate and booking clock after testing.

```sh
node local/practitioner-schedules/appointments.mjs /path/to/new-stack
pnpm exec vitest run tests/appointment-occupancy.test.ts
```

The database suite exercises the lifecycle matrix, historical buffers/price, genuine OAuth, RLS, cross-tenant FKs, revision history, half-open overlaps and two real competing PostgreSQL connections. The adapter specs cover incorrect, partial, stale and denied responses. The PR workflow also runs standalone security regressions, M3, historical demo parity, build and Account compatibility. Browser-visible functionality is unchanged; Playground bookings remain synthetic.
