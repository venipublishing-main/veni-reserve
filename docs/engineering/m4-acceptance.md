# M4 Appointment Engine acceptance

**Engineering recommendation for independent local review.** The scarce-capacity gate concerns commitments in the canonical database. Success requires one compatible Staff allocation per occupied interval, deterministic duplicate handling, and complete revision, Participant, receipt and outbox records. The bounded scope is an authenticated business operator, explicitly provisioned Customer, grid and source policies, and Staff-only scarce capacity. The transaction implementation tested is PR #50 at `f523869934cc6a055558d7f78f730f6b6acc0416`. M4.4 adds fixtures, checks and evidence. [Ledger §14 and Milestones 4–5](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [Architecture Decision Register](https://docs.google.com/document/d/1PJb19Gw-DSyJxUWBzVf0L0GXkSZe6vKQkisdn-Kpq8Q/edit)

| Gate | Recommendation | Basis |
| --- | --- | --- |
| A. Local M4 engine | **PASS** for the provisioned operator path | Genuine competing transactions, complete-row rollback comparisons, explicit lost-response reconciliation and persisted-state assertions. Independent acceptance remains the reviewer's decision. |
| B. Local M5 development | **CONDITIONAL PASS** | The scheduling and transaction contracts support synthetic vertical-slice work. Define publication, principal, Customer and receipt authority before adding a public writer. |
| C. Hosted or public bookings | **FAIL** | Website adoption, Account entitlement, trusted provisioning and public security contracts are outstanding. Large rosters and same-tenant contention also need capacity planning. |

## Trace from API to durable records

PRs #38–#47 supply the working-day evaluator, recurrence, dated changes, effective Service day, roster, extra hours, window, occupancy and resource contracts, and fresh proposal facade. See the [per-slice M3 trace](m3-acceptance.md). The following rows trace the additional M4 paths. All use the approved confidential Reserve OAuth client, matching live session/user and current consent. Authenticated business operations also require a tenant-bound active membership. Public invoker functions delegate to restricted implementations with fixed search paths.

| Slice / operation | Authority and protected work | Durable outcome and evidence | Limit / owner |
| --- | --- | --- | --- |
| [M4.1, #48](appointment-foundation.md), canonical row | Tenant-composite Staff, Service, Location and actor FKs. Guard trigger validates identity, revision and lifecycle. Stored buffered range and partial GiST exclusion cover SCHEDULED, CHECKED_IN, IN_PROGRESS. | Typed immutable booking identity and revision snapshots. `appointments.mjs` covers 1 ms overlap, exact adjacency, isolation and history. | Reserve owns Staff capacity. Shared allocations require their own authority. |
| M4.1, read canonical occupancy | `reserve_read_appointment_occupancy` uses availability read-all/manage-all on an enabled tenant and active practitioner. One bounded snapshot. | Exact absolute overlapping intervals, count and observation time. No reference or Customer projection. | Reserve owns this input. The read confers no lock. |
| [M4.2, #49](operator-booking.md), create | ACTIVE tenant, `appointments.create`; scheduling projections also check availability read-all/manage-all. Verify proposal and actor, reconcile receipt, advance generation, validate tenant Customer and resolve current assignment under SERIALIZABLE. Check DB time, source health, eligibility, grid, occupancy and GiST. | Server-derived ADMIN/SCHEDULED/NOT_REQUIRED, stable UUID, historical values, one PRIMARY Participant, history v1, creation receipt and pending created event. `operator-booking.mjs` + integrated journeys. | Trusted Customer and explicit negative source policies manually provisioned locally. Reserve/Website. |
| [M4.3, #50](operator-lifecycle.md), move | ACTIVE tenant, read_all + update_all and availability access. Fence, row lock, expected revision, SCHEDULED only. Same assignment resolver as creation. Exclude only tenant's exact canonical Appointment ID. | SQL compare-and-set updates row and both capacity boundaries. Previous and new snapshots, operation receipt and rescheduled event. Same reference/Participant. Late failures retain old allocation. | Staff-only allocation. Reserve. |
| M4.3, cancel | read_all + cancel_all. Same fence, lock and revision predicate. M4.1 graph allows SCHEDULED → CANCELLED. | Private bounded reason on immutable revision-linked receipt, history and cancelled event. Capacity releases at commit. No provider lookup. | Operator authority. Customer self-service deferred. |
| M4.3, lifecycle | read_all + update_all. Validate target against M4.1 graph and SQL expected revision. | Status change, matching history and event. COMPLETED/NO_SHOW release occupancy. CHECKED_IN/IN_PROGRESS retain it. | Terminal corrections require a separate policy. |
| M4.3, confirmation | read_all + update_all. Same revision discipline, active states only. | Independent confirmation revision/event. DECLINED retains scheduled capacity. | Payment and notification handling deferred. |
| M4.3, read current | `reserve_operator_appointment` requires ACTIVE tenant and read_all; exact tenant/UUID lookup. | Current reference, assignment, timing, revision, status and confirmation. Unknown and foreign UUIDs return the same scoped rejection. | Public confirmation requires a separate projection. |
| M4.2/M4.3, replay | Recheck current operator authority, select by tenant and verified user. Creation has a dedicated operation table. Mutations add the operation to the key. Compare canonical arguments before state/revision validation. | Original creation projection comes from immutable v1. Mutation receipt returns its original operation and revision. No new events or history. | Keep the same UUID after uncertain transport. Receipts retained with Appointment. |

The Tenant fence orders writers and changes to catalogue, schedule, dated exceptions and source requirements. A conflicting generation aborts the stale serializable snapshot. The operator adapters retry the same command at most three times, then report exhaustion. The GiST constraint also protects direct database writes within its Staff scope. Post-commit side effects require a separate consumer. [Creation and lifecycle SQL](../../integration/veni-publishing/supabase/migrations) · [Complete journey and contention suite](../../local/practitioner-schedules/engine-acceptance.mjs)

## Ledger decisions

| VR | Implemented or deferred acceptance case |
| --- | --- |
| 131–133 | Status and confirmation vary independently. All six statuses use the accepted graph. Moves preserve identity. Future payment state is deferred. |
| 134–136 | Holds remain a separate deferred domain. Three active statuses consume capacity. References identify bookings, and every operational read/write still requires authenticated tenant authority. |
| 137–139 | ADMIN origin is server-derived, independent of status. Fresh protected assignment and the database exclusion guard each create or move. |
| 140–141 | Public-channel idempotency and Customer matching are M5 prerequisites. The operator channel already reconciles retries and takes an existing tenant-owned Customer UUID. |
| 142–144 | Booking snapshots, all-or-nothing rescheduling and stateful cancellation are exercised through real writes and rollback injection. |
| 145–147 | Scoped self-service credentials, Appointment Series, finite occurrence creation and all-or-nothing series allocation are deferred. |
| 148–150 | No Preference commits a concrete deterministic Staff assignment. Current operator responses omit private reasons. Customer-facing answers/notes are deferred. Every successful mutation journals a revision. |
| 151–153 | Pending revision events implement the transactional side of post-commit delivery. Live mirrors, dispatch retries and business override workflows are deferred. Required disconnected sources block the affected booking. |
| 154–157 | Retention and hard capacity checks apply today. Force-booking, public self-service policy checks and external consumer deduplication remain separate work. |
| 158–160 | History retains prior rules/price. Tenant scope is verified for subject IDs and caller. Contending, stale and revoked proposals have safe outcomes. |

## Concurrency, revision and integrity evidence

All scenarios use independent HTTP requests carrying genuine local OAuth tokens. Config contention uses an additional real PostgreSQL connection and checks `pg_blocking_pids`. The integrated suite examines all six operational tables for its fresh tenants. It checks each active buffered interval, one primary Participant matching the creation fingerprint, operation-to-actor attribution, exact snapshot chaining, contiguous revisions, event type and revision, and orphan absence. M4.1's privileged schema fixtures can intentionally predate the Customer/receipt domain. They are kept out of operational cardinality assertions.

| Workload | Permitted and checked committed result |
| --- | --- |
| 2 and 4 distinct creates, same occupied time | One Appointment and complete related records. Any loser creates none. |
| Concurrent identical create / move / cancel | One logical operation. Equal original receipts, one corresponding revision/event. |
| Two moves / move versus cancel / status versus move / confirmation versus move | Exactly one change at the expected revision. Other command receives revision conflict. |
| Create versus move into same destination | Exactly one owns the new capacity. Losing move retains its old row and capacity. |
| Cancel versus new create | Cancellation commits. New booking either sees old capacity and fails or sees released capacity and commits. Final occupancy identifies the serial outcome. |
| Config versus create / move | Both wait behind a verified DB blocker. Enabling a required Resource then prevents commitment. |
| Independent staff / independent tenants | Both Staff commitments survive. The second tenant commits while the first tenant has a deliberately held fence. |
| No Preference assignment / final available Staff | With first Staff occupied, only the eligible alternative can win. Two requests for the final Staff yield one winner. |
| Revocation versus a waiting command | An already-authorised overlapping command can commit before revocation in serial order or reject on a fresh attempt. Every subsequent request/replay is denied. |
| Lost HTTP success | Discard the complete successful response for both creation and move. Identical resubmission reconciles the original committed receipt, including after later mutations. |

Creation fingerprint fields are version, Service, Location, start, selection, practitioner and Customer. The mutation fingerprint includes version, Appointment, expected revision, Service, Location, instant, selection, practitioner and operation-specific value. Replays recheck authority before returning stored information. The custom-role test uses the same creation UUID in two actor scopes. The two-tenant test uses the same UUID across tenants. Mutation and creation use separate receipt namespaces. Each updating SQL statement carries the expected revision in its WHERE clause.

**Atomicity evidence.** Existing suites inject a Participant FK failure and late history/outbox failures, test both buffered boundaries, exact adjacency, 1 ms overlap and historical pricing. The integrated suite additionally fails the initial history insert, creation receipt, mutation receipt, cancellation history and moved outbox. It compares whole rows in all six relations before and after failure, including the original active allocation. An injected SQLSTATE 40001 at outbox insertion exhausts all three attempts and leaves no durable success. Real generation conflicts exercise fresh-snapshot retries separately. Deadlock retry routing also has an adapter test. A physical cyclic deadlock is not claimed.

**Enforcement.** Composite FKs enforce tenant-consistent references. History and mutation receipts have immutable triggers. The outbox FK binds an event to a journal revision and uniqueness prevents a duplicate event of that type/revision. The creation receipt is insert/select-only for its executor. The protected writer guarantees the *presence* of exactly one required participant, receipt and event. The FK alone only validates rows that exist. The procedure and transactional trigger together maintain revision-chain continuity. The audit checks direct grants, private helper boundaries, RLS and non-login/non-bypass roles. Privileged maintenance still requires quiescing the path.

**Permission evidence.** The suite exercises read-only, create plus availability-read, read/update plus availability-read, and read/cancel without update. Existing suites cover ordinary Owner/Admin/Reception, own-only Staff, sibling client, revoked consent, revoked session, disabled tenant, foreign subjects, anonymous requests and projection privacy. The database's approved-client predicate starts closed. The disposable fixture binds a single registered client while it runs. Website must establish the environment-specific binding. [Creation tests](../../local/practitioner-schedules/operator-booking.mjs) · [Mutation tests](../../local/practitioner-schedules/operator-lifecycle.mjs)

## Scheduling parity and source authority

The differential suite uses the same effective Service-day JSON and evaluation clock for the TypeScript minute evaluator and SQL predicate. It then calls the authenticated M3 named or aggregate facade with canonical occupancy and compares the decision with an actual M4 creation and move. A successful creation is cancelled before the move probe so the tested destination is free again. A mismatch of winner or effective service end fails the test. SQL minute eligibility intentionally excludes occupancy, which the shared assignment resolver applies before writing. A move can overlap its own reservation; a general public-style availability preview has no authority to exclude it. More detailed M3 rejection vocabulary is expected. [Parity harness](../../local/practitioner-schedules/engine-parity.mjs)

| Input | Current source and trust level | Remaining integration owner |
| --- | --- | --- |
| Tenant, publication and entitlement | Persisted Account sessions, Reserve membership, capability and ACTIVE state. The operator gate is locally provisioned. Public publication/entitlement is a separate decision. | Website/Account must validate product, organisation/business, expiry and revocation. |
| Customer, Participant | Existing private tenant Customer UUID seeded locally. Atomic PRIMARY Participant and composite FKs are operational. | Reserve needs privacy-preserving creation/matching and proof of booker authority. |
| Catalogue, eligibility, timing, hours | Persisted M2 Service/Location/Staff, three relationships, effective duration/buffers, recurring schedules, immutable dated changes and booking window. | Reserve owns configuration. Website owns canonical ledger adoption. |
| Trusted grid and operational policies | `operator_booking_gates` enables the transaction generation; `operator_booking_policies` supplies per-Staff grid and external requirement. Fixtures provision both. M3 grid uses trusted server injection. | Reserve must bind both preview and commit to the same revisioned inventory. |
| Staff occupancy | Canonical stored buffered Appointment ranges for three statuses. The M4 reader supplies verified scope/count/time to M3; M4 commits also use GiST. | Reserve owns local authority. |
| External busy | Connections and reads are adapter contracts. A required M4 source eliminates its candidate until transaction-safe support exists. | Calendar integration owner. |
| Location hours and capacity | `operator_booking_locations` explicitly declares each requirement. M3 closures are persisted; recurring Location hours and protected allocations are separate. Enabled unsupported requirements deny commit. | Reserve Location/domain owner. |
| Required Resources | `operator_booking_services` declares Service-at-Location requirements. M3 accepts verified adapter inputs. M4 lacks an authoritative allocation writer. | Resource owner must add collision-safe allocations in the same transaction. |

A structurally valid empty registry cannot prove that a business has no external calendars, constrained Location or required Resources. Current fixture flags are explicit synthetic setup. Before operational enablement, the configuration owner must inventory dependencies, verify negative declarations, version the binding and change both the requirement and tenant fence atomically with source enablement. Preview must consume the same authoritative configuration version and reject stale/unavailable discovery. Keep flags required during outages. Activate a supported source only after freshness, allocation and rollback proofs. A copied table of disabled defaults cannot establish this authority.

## M5 handover and release decisions

The bounded immediate operator workflow has no observed need for Booking Holds. The committed allocation, deduplicated retry and safe rejection of stale capacity resolve contention. If a future multi-step public workflow needs a guaranteed time during checkout, first measure abandonment or external wait times and define a separately authorised expiring allocation with atomic consume/release and idempotent expiry.

| Public journey | Smallest safe next slice |
| --- | --- |
| Business → Service → Location → Staff/No Preference | Define narrow published read models. Verify central entitlement, publication state and tenant binding. Filter private metadata and enforce bounded pagination and query cost. |
| Date/time | Compose the verified sources above behind a rate-limited public availability reader. Preserve full roster semantics, freshness and failure handling. |
| Client details → Questions/Consents | Resolve public booker authority, safe Customer creation/matching, primary Participant and applicable versioned questions/consents. Avoid enumeration and name-only matching. Specify retention and access. |
| Review → authoritative commit | Define a distinct public principal, actor attribution, channel-scoped receipt, anti-abuse limits and duplicate reconciliation. Reuse shared assignment under SERIALIZABLE, capacity protection, historical snapshots, journal and outbox. Recheck publication and required consents at commit. Keep ADMIN RPC grants confined to operators. |
| Stale slot → confirmation | Preserve entered details, re-query valid options, and require a new choice for a changed proposal. Return a minimal scoped receipt after commit. Separate accessible confirmation from downstream notifications. Provide responsive keyboard/screen-reader-tested journeys and abuse tests. |

M5 can start with read models, authority contracts and synthetic interface design. A public writer depends on all commit-side prerequisites above. Website owns canonical migration review and explicit staging adoption. Public service enablement, VVB and live dispatch require separate decisions. The performance envelope and reproducible commands are in the [measurement report](m4-performance.md).

## Verification record

The acceptance harness revision is `57a0f70a41cb5e4272ee991106e87511b3837549`. Its protected application and SQL are identical to the PR #50 head named above. The Windows disposable stack replayed 20 migrations from the pinned Website ledger through M4.3, including the M4.1 btree_gist dependency. Preparation rejects duplicate migration versions. The populated upgrade compares ordered whole-row digests and counts of Appointments, history, creation receipts, Participants, outbox and dated exception revisions. CI seeds M4.1 privileged records before the upgrade as well as operational M4.2 records. The integrated suite snapshots tenants already containing M4.3 receipts and compares their six complete operational relations again after new journeys. M4.4 needs no forward schema migration.

| Separately run Windows checks | Result |
| --- | --- |
| Typecheck, lint, application suite, shared Account compatibility, production build | 704 application tests and 3 compatibility tests passed. |
| Historical demo and accepted database suites | 720 comparisons, 80 M3 scenarios, 7 M4.1, 14 M4.2 and 9 M4.3 scenarios passed. |
| Integrated journeys, authority, concurrency, rollback | Eight grouped tests. Before/after records and observed waits supplement returned receipts. |
| Differential scheduling | 19 stable-input comparisons covering split periods, grid anchoring, duration override, both buffers, absences, closure, positive and cross-zone grants, DST gap and fold, local midnight, canonical occupancy and equal notice/horizon boundaries. Winner and occupied scheduling decisions use the current projection. |
| Advisor and API boundary | Security advisors reported zero findings. Browser-facing code is unchanged; no new browser acceptance is claimed. |

The draft PR checks provide separate GitHub evidence: `validate` runs the application, compatibility, parity and build checks; `practitioner-schedules` reconstructs and tests the combined ledger, replays the populated upgrade and prints the compact runner measurements; `database-security` runs the standalone pgTAP, real-connection, genuine Auth/PostgREST and local UI persistence/regression suites. These jobs use synthetic local services on the runner. The draft PR head identifies the precise evidence-package revision associated with the run.

The final Windows populated rehearsal preserved 30 Appointments, 38 history rows, 20 creation receipts, 20 primary Participants, 20 outbox events and 7 dated exception revisions, comparing every column. After M4.3 mutations produced 31 operation receipts, the integration acceptance run verified those tenants' existing six relations still matched their complete snapshots. Both Windows and GitHub matched all 19 parity cases. The role, transaction and source review found no schema correction necessary for the bounded gate. The high independent-slot retry exhaustion and lack of operational source provisioning remain release blockers. [Linux migration and engine evidence](https://github.com/venipublishing-main/veni-reserve/actions/runs/45331262222/job/138232780396)

All three GitHub jobs passed on evidence-package commit `f176cb8ab3d42f460e7c8be91fbc8107a7da5c31`. The standalone security job passed 718 pgTAP assertions, five real-connection checks and 808 genuine Auth/PostgREST assertions; it restored the canonical config and reported zero remaining synthetic fixtures. [Full CI run](https://github.com/venipublishing-main/veni-reserve/actions/runs/45331262222)
