# Authenticated operator Appointment creation

M4.2 is a Website-ledger migration candidate stacked on M4.1 commit `715af209dc1f84f83a95463e6014fa517d6fca33`. The local operator path creates one Appointment, one concrete Staff assignment, one primary Booking Participant, revision-one history, one durable request receipt and one pending outbox event in a single PostgreSQL transaction. It consumes Staff capacity only. [Migration](../../integration/veni-publishing/supabase/migrations/20261123064233_reserve_atomic_appointment_commit.sql) · [M4.1 domain](appointment-foundation.md) · [Master Product Ledger §14](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## Contract and provisioning

`reserve_create_operator_appointment(target uuid, service uuid, location uuid, start_ms bigint, selection text, practitioner uuid, customer uuid, request_key uuid)` accepts eight proposal fields. Supply a whole-minute UTC epoch-millisecond instant. Named selection binds its exact Staff UUID. No Preference requires a null practitioner. The server derives the author, effective rules, price, confirmation and origin. A successful response contains only `appointment_id`, `booking_ref`, `staff_id`, and `start_ms`. A booking reference confers no access. The server helper calls the RPC with the operator's existing OAuth transport. There is no new browser route. [Server contract](../../app/lib/operator-booking.server.ts)

The existing Reserve client/session/consent verifier, an active Membership, an ACTIVE tenant and the existing `appointments.create` capability are required. Owner, Admin and Reception have that capability. SETUP businesses and own-only Staff cannot book. The invoker RPC delegates to a fixed-search-path, non-login, non-bypass executor. Catalogue and Appointment reads have scoped column grants and tenant RLS. Inserts are limited by table-specific policies, including the verified actor on history and receipts. Anonymous and service roles have no writer grant; authenticated users receive RPC execution only. The database reauthorises even a receipt replay.

The private Customer table introduces only tenant and stable UUID. An authorised provisioning process must establish the Customer before submission. Name matching, contact information, CRM, dependants and identity matching are deferred. A Customer has no implicit Account User or Staff identity. Participant links require both tenant-composite foreign keys. A primary key on tenant/Appointment limits the initial path to one primary participant; the only operational writer unconditionally inserts that participant before commit. Foreign and unknown Customer IDs receive the same response.

### Operational source policy

The migration starts with empty policy tables. A trusted provisioning process must enable the tenant gate and establish each applicable policy before a write can proceed. The fixture does this solely in the disposable database. These rows are the authority for enabling optional dependencies on this operator path.

| Scope | Required database policy | Failure behaviour |
| --- | --- | --- |
| Tenant | Enabled gate and transaction generation | Missing gate rejects creation. |
| Location | Explicit opening-hours and single-capacity requirement flags | Either enabled requirement blocks until an authoritative hours/allocation path exists. Dated closures from M3 are always enforced. |
| Service at Location | Explicit Resource requirement flag | Missing policy or required Resource blocks. |
| Staff | Trusted grid in minutes and external busy-source requirement | Missing row or required external occupancy excludes that candidate. A verified healthy alternative may win No Preference. |
| Staff Appointment occupancy | Canonical M4.1 stored buffered intervals for capacity-consuming states | The database reads inside the transaction. The GiST exclusion constraint is the definitive Staff collision guard. |

Operational preview composition should use the same provisioned grid and source configuration. Changing an external binding must change its authoritative requirement before enabling it; a copied or stale inventory cannot establish a verified disabled state. This slice supplies no config-management or Customer-creation endpoint. New operational writers for those domains must keep the transaction fence and ownership checks. Capacity-N, resource pooling, shared allocation writes and external provider calls are outside this writer.

## Atomic sequence and isolation

1. PostgREST starts a SERIALIZABLE transaction via the public function's isolation setting. The private implementation checks the actual transaction isolation, OAuth session, membership, tenant lifecycle, capability and typed proposal.
2. Reconcile an existing request for the same actor/tenant. For a new request, update the enabled tenant's generation row and claim its key with a fresh Appointment UUID. The receipt's deferred tenant/Appointment FK permits this ordering and prevents a committed orphan.
3. Under that protection, resolve Location timezone and the required per-scope policies. Named mode reads the Staff schedule zone and M3 Service day. No Preference uses the complete M3 Location-day discovery RPC and each candidate's practitioner-local projection, in M2 sort-order/UUID order. Both use the same lifecycle, online flags and three explicit eligibility relationships. No roster truncation or database timeout increase is used.
4. The SQL single-start predicate consumes the trusted projection. It requires a uniquely resolvable wall minute and endpoints, per-period grid anchoring, unioned recurring/positive coverage containing duration plus both buffers, and an inclusive booking window. Positive grants retain their creation-zone anchor; cross-zone coverage is clipped by verified absolute minutes. Absences and Location closures subtract from the full occupied span. The transaction reads canonical active Appointment ranges and tries legitimate alternatives in order.
5. Validate the required Customer. Resolve Service/Staff/Location display names, price override or Service price, currency override or tenant currency, the effective duration/buffers, zones, booking bounds and grid. Immediately before the write, reapply M3's window function with the database wall clock. The protected projection and final clock check must both accept the proposed start.
6. Insert the concrete Appointment as `ADMIN`, `SCHEDULED`, `NOT_REQUIRED` at revision 1. M4.1 computes the stored half-open occupied range and checks the partial GiST exclusion; its trigger records the original snapshot. Insert the primary Participant and the pending outbox event. Read the durable result from the immutable initial revision. Any failure rolls back the fence advance, receipt, record, history, participant and event together.

A tenant's generation row serialises new operator bookings in this first bounded implementation. Row triggers on the authoritative Reserve catalogue, settings, schedules, dated exceptions and source policies advance the same fence inside configuration transactions. A separate non-login trigger role has only the privileges to advance an existing gate. When a config change commits after a writer acquired its snapshot, PostgreSQL detects the conflicting fence version. A subsequent attempt starts a fresh transaction. This also covers newly inserted dated exceptions and eligibility links. The gate protects the decision including No Preference assignment. The Staff GiST constraint additionally covers competing active occupancy writes. Session, consent, Membership and tenant status are checked at the transaction snapshot; overlapping revocation and booking may serialise in either order. A later request after revocation is denied. Truncation or disabling triggers is a privileged maintenance operation requiring the booking path to be quiesced.

The commit scope currently has no operational shared Location/Resource allocations. A future integration must recheck each required subject under collision-safe locks/constraints and commit its allocation in the same transaction. A healthy preview, an empty synthetic registry and a previously selected practitioner carry no commit authority. [M3 acceptance and limitations](m3-acceptance.md) · [PostgREST transactions](https://docs.postgrest.org/en/stable/references/transactions.html) · [PostgreSQL isolation](https://www.postgresql.org/docs/17/transaction-iso.html)

## Idempotency, history and outbox

Generate one UUID per logical submission. The durable identity is tenant + verified User + request key in the dedicated operator-create receipt table. A typed JSON array stores the versioned canonical request fingerprint (Service, Location, instant, selection, practitioner and Customer). Reuse with different data produces a conflict. Concurrent equal requests resolve to the same creation result after a fresh-snapshot retry. An unrelated actor cannot retrieve it. Keep receipts for the lifetime of their Appointments; this slice provides no expiration or deletion path. The recorded Membership and generation identify the commit context. Effective values remain in M4.1 history.

Each outbox row has a generated event UUID, tenant, Appointment, type, committed revision, creation timestamp and `PENDING` state. A unique tenant/Appointment/type/revision constraint deduplicates `appointment.created`; its FK points to the actual history revision. There is no sensitive payload or dispatch worker. A replay returns the original receipt without reinserting history or an event.

| Outcome | Operator handling |
| --- | --- |
| `unauthorized` | Reauthorise; no booking details returned. |
| `invalid_input` | Correct the proposal; invalid UUID/type or unexpected RPC arguments can also be rejected by PostgREST before SQL. |
| `subject_unavailable`, `ineligible` | Check the tenant-scoped subjects, existing Customer, selection and current eligibility. |
| `booking_window`, `unavailable_start`, `capacity_conflict` | Re-read available starts. Named mode never substitutes a different Staff Member. |
| `required_source_unavailable`, `policy_unavailable` | A necessary policy or source could not authorise this slot. |
| `idempotency_conflict` | The key belongs to another proposal in this actor's scope. |
| `40001` or `40P01` | The server helper retries the exact proposal/key in fresh transactions, at most three attempts, then returns `retry_exhausted`. |
| `transaction_unavailable`, `outcome_unknown` | A database rejection rolls back. A timeout, lost response or malformed success can leave the client uncertain. Reconcile by resubmitting the identical request with the same key before any new booking attempt. Private DB diagnostics are suppressed. |

## Acceptance and M4.3 handover

The guarded suite runs genuine Reserve OAuth/PostgREST requests, competing sessions and late database failures. It verifies all five committed record counts, replay after concurrent retries, both buffer boundaries, one-millisecond overlap, live eligibility and price changes, stale previews, absences/closures and cancelled positive hours. It observes a real PostgreSQL lock wait against an in-flight config write. Differential fixtures compare the SQL predicate with M3 across the New York 23- and 25-hour transition dates. Run after the M3 and M4.1 suites on the disposable stack; they each own the fixture client and clock. [Transaction tests](../../local/practitioner-schedules/operator-booking.mjs)

```sh
node local/practitioner-schedules/operator-booking.mjs /path/to/disposable-stack
pnpm exec vitest run tests/operator-booking.test.ts
```

For M4.3, preserve Appointment identity and primary Participant across a move. Require a separately authorised operation, expected revision and operation-specific idempotency identity. Revalidate new Staff, time, Service, Location, policy and capacity under protection for old and new subjects; exclude only the Appointment being moved. On failure retain its original allocation. Cancellation releases all consumed capacity while retaining history. Insert revision-specific outbox events in the same transaction. Delivery workers, customer-facing booking and external allocations require separate work.

Hosted adoption remains Website-owned. This local, two-practitioner contention proof establishes correctness for scarce Staff capacity. Serialising new writes per tenant trades throughput for a defined commit order. M3.10's larger-roster blocker remains: aggregate p95 about 3.8 seconds at 20 eligible Staff, 10/14 timeouts at 50 and 14/14 at 100. Reassess lock granularity, nested SQL projection cost and real-source performance before any hosted rollout. [Measured baseline](m3-performance.md)
