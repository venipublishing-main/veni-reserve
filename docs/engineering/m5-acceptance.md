# M5 public booking acceptance

**Engineering recommendation for independent review.** Gate A passes for a synthetic, fixed-terms self-booking with one primary attendee and explicitly provisioned Staff capacity. Gate B is a conditional pass for local M6 development using the existing scoped operator interfaces. Gate C fails for hosted public booking. The acceptance unit is a committed tenant-owned Appointment with its Participant, evidence, receipt, history and pending event. A rendered review or an advisory time grants no capacity.

The dependency is reviewed M5.4 commit `9cb23948f5d4b5aa10c586642b6fe66f511f73cb`. Its first review identified the discard race. The second accepted the corrected single-listener ordering and required a deliberate next journey and historical confirmation. The exact tested M5.5 SHA is the head SHA of the linked PR check run. [M5.4 reviews](https://github.com/venipublishing-main/veni-reserve/pull/55) · [Master Product Ledger, §§15.15–19 and §§15.27–28](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## Traceability

Paths in the evidence columns are relative to `local/published-catalogue/`. Each suite runs against the same pinned disposable architecture. Fixture administrators provision synthetic configuration and inject failures. Public bookings use the restricted transport, and later operator commands use a real scoped OAuth session.

| Slice and source | Authority and persistence | Automated and Edge evidence | Adoption and limits |
|---|---|---|---|
| [M5.1 catalogue](published-catalogue.md), `catalogue.sql` | Approved slug, current generation, ACTIVE Tenant and Account decision. Public DTO allowlists visible Service, Location and selectable Staff. | `acceptance.mjs` 46 groups, `browser.mjs` selection and navigation | Website owns publication and ledger, Reserve owns projection. Publication fixture is loopback only. |
| [M5.2 advisory](advisory-availability.md), `day-reader.mjs` | Restricted reader resolves current eligibility, local date, schedule, windows and canonical occupancy. Reading creates no allocation. | `availability-acceptance.mjs` 13 groups, two 19-case parity suites, `browser.mjs` | Reserve owns scheduling and source policies. Supported allocations use Staff only. |
| [M5.3 proposal](customer-booking-proposal.md), `proposals.mjs`, `form-contract.mjs` | Same-origin, nonce-bound ten-minute draft. Private versioned form revisions bind evidence. Details and answers remain temporary until a real commit. | `proposal-acceptance.mjs` 12 groups, `form-domain.mjs`, `proposal-browser.mjs` | Reserve and the tenant own form/terms configuration. Only the supported self-booker can commit. |
| [M5.4 commitment](public-booking-commitment.md), `commit.sql` and `commit-validation.sql` | Tenant-bound public principal, signed reviewed request, dedicated private executor, SERIALIZABLE tenant fence, capacity exclusion, revision-specific evidence and credential-scoped receipt. | `commit-acceptance.mjs`, `commit-races.mjs`, `commit-http.mjs`, `commit-lifecycle-http.mjs`, five deterministic interleavings and `commit-browser.mjs` | Website owns migration/Account adoption. The trusted transport controls the transaction through COMMIT. |
| M5.5 repeat, historical confirmation and handover, `proposals.mjs`, `commit-page.mjs` | A confirmed receipt authorises a purpose-specific same-origin repeat POST. Its HttpOnly permit applies only to the preceding credential. A new reviewed journey gets a fresh principal, key and secret. | `journey-acceptance.mjs`, extended lifecycle and held-write cases, desktop/mobile `commit-browser.mjs` | Reserve owns the local handler. One browser carries the current submission credential. Operational receipt support and retention belong to Website/operations. |

## Ledger §15.27 acceptance

| Case | Local classification and evidence |
|---|---|
| A · First-time booking | Implemented. Named public journey writes a new unverified Customer without creating an Auth User or Membership. |
| B · Single Location | Implemented. Wheel introduction automatically selects River studio. The Appointment contains its concrete Location ID. |
| C · Multiple Locations | Implemented. A temporary fixed-terms Handbuilding fixture offers the two eligible sites. The HTTP journey selects Online studio and verifies the committed Location. |
| D · Selectable Staff | Implemented. Catalogue groups verify that named lists contain only selectable public Staff. |
| E · Hidden No Preference | Implemented. Noon at River is available to the hidden practitioner alone. The private Appointment identifies them. HTTP and Edge confirmation say “No preference”. |
| F · Unavailable times | Implemented. Day DTO and errors omit rejection diagnostics, hidden identities and roster counts. |
| G · Provisional selection | Implemented. Operator takes a selected interval before the final submit. |
| H · Stale recovery | Implemented. Desktop Edge retains valid details and current consents, selects another start and confirms one booking. |
| I · Double submission | Implemented. HTTP duplicate taps coalesce. PostgreSQL receipts and capacity constraints arbitrate independent transactions. |
| J · Private customer resolution | Implemented through separate unverified identities. The same contact in two journeys gets different Customer IDs. Private matching is unsupported. |
| K · Required evidence | Implemented. Exact current revision, typed answer and affirmative acknowledgement are validated at commit. |
| L · Marketing refusal | Implemented. A false choice persists as refusal. Omission persists no optional evidence row. |
| M · Successful booking with delivery pending | Implemented for confirmation and a durable pending event. Actual downstream delivery and provider-outage testing are deferred. |
| N · Reference-only access | Implemented for receipts. A displayed reference grants no authority. Operational self-service is deferred. |
| O · Self-service isolation | Deferred. No public management endpoint exists. |
| P · Back and refresh | Implemented. Edge navigation, duplicate submit, confirmation refresh and restarted-listener recovery preserve one creation. |
| Q · Dependent choices | Implemented for the supported service/selection flow. The catalogue validates parent selection; the proposal retains compatible people data and filters answers against current item revisions. |
| R · Accessible journey | Conditional. Two Edge viewports exercise native labels, required controls, keyboard focus, live status, heading/link/button roles and overflow. Actual assistive-technology user testing remains open. |
| S · Theme cannot conceal controls | Deferred for operational Theme publication. The fixed local template owns mandatory controls and CSP. |
| T · Unavailable tenants | Implemented. Suspended, archived and unpublished tenants fail the projection; a concurrent withdrawal or suspension rejects a stale booking. |
| U · Deep links | Implemented. The catalogue and protected writer independently resolve current tenant, selection and generation. |
| V · Booking truth | Implemented. Confirmation requires database commit or scoped receipt reconciliation. No analytics or communication signal authorises it. |

Unsupported commitments include on-behalf/group booking, hidden or variable prices, unverified external busy dependencies and shared Location/Resource allocation. These constraints are intentional. The hosted gate fails its operational dependencies below.

## Journeys, outcomes and persistence

| Journey | Acceptance observation |
|---|---|
| A and C · Named / single Location | Service-first Edge flow and HTTP journey agree on the canonical service, assigned Staff, location, start, 60-minute duration and amount. |
| B · No Preference | Public reader supplies an eligible start. PostgreSQL assigns the hidden Staff member. The HTTP and browser responses use the public selection label. |
| D · Multiple Locations | Scoped synthetic configuration sets fixed terms before publication. The operator gate explicitly provisions the second site. The fixture restores its original configuration after verification. |
| E · Stale capacity | A competing authenticated operation consumes the first start. Only the reselected Appointment commits. |
| F · Lost response | The listener drops the response after COMMIT. A restarted listener with the draft removed reconciles the original receipt even after new-booking authority is revoked. |
| G · Deliberate repeat | The same browser explicitly starts another appointment. A late replay of the first request can recover only its first receipt. The first booking's complete evidence is compared before and after the second. |
| H · Abandon / expiry | The lifecycle suite checks all eleven affected relations. Losing proposals insert zero operational rows. |

**Outcome handling.** An unsubmitted draft may be edited or discarded. A prepared review has a server-sealed ticket and remains uncommitted. Book claims the registered draft before its first receipt read. Duplicate Book requests join it. Other mutations receive 409 while it is running. Immediately before a new write the handler checks the same draft, ticket, review step and deadline. Expiry before writing rejects it. Expiry after the writer starts lets the database resolve the outcome. A definitive failure permits a same-key retry or correction. A stale start returns to availability. A confirmed receipt displays original booking terms, including after later rescheduling, cancellation or status changes.

A lost response, unavailable receipt lookup or unknown transport result presents a status check. A surviving in-flight writer and its receipt reader share a database advisory lock. After process loss a missing receipt alone cannot establish non-commitment. An expired credential provides no proof of absence. In both cases the handler preserves the credential and directs the customer to the business if recovery cannot establish the result. For an observed, safely expired prepared draft the listener keeps at most 128 short-lived keyed proofs with no contact data; eviction or restart falls back to conservative recovery. A deliberate action and current catalogue authority are required to start again. A delayed repeat response contains only a permit bound to its old credential. It cannot erase a newer receipt cookie.

**Authority and privacy.** The scoped private Account adapter evaluates business, product, capability, basis, validity and revocation. Published DTOs allowlist display fields. The review uses absolute starts and exact question and policy revisions. The private submission role can prepare, commit and recover only. Its non-login executor uses RLS, fixed search paths and transaction-scoped scheduling authority. A setting alone confers no authority. The protected database path recomputes eligibility and occupancy and rechecks publication/entitlement at COMMIT. Anonymous callers receive no operator mutation or private-table grants. Public references and customer contact information authenticate nobody. Cookie secrets stay HttpOnly; URLs contain public selection IDs and time, never Customer IDs or contact data. Review displays the customer's own input. Confirmation and ordinary error pages omit contact, answers, policy choices, internal IDs and SQL diagnostics. Operational logs require a separate deployment review.

**Evidence integrity.** Each supported creation writes one public principal, unverified Customer/profile, Appointment, primary Participant, booking-time people context, applicable answers, explicit consent choices, initial history, scoped receipt and pending creation event. Tenant-composite foreign keys and revision keys constrain evidence. Real operator sessions can read, move, change confirmation, cancel, check in, advance to IN_PROGRESS, complete and record NO_SHOW. Terminal paths use separate public bookings. The original receipt, origin principal and initial history remain historical. Operator changes record the actual Member. An independent tenant cannot retrieve the Appointment.

**Concurrency and atomicity.** The suite covers two/three competing submissions, changed payload, identical requests, operator create/move/cancel, the last No Preference assignment and independent Staff/time and tenants. Held database transactions change publication, tenant status, Account, policy/question revisions, required contact, service terms, Staff/Location eligibility, working week, dated absence and required source. Expiring the Account decision after a successful writer statement and before COMMIT rolls it back. Tests compare actual canonical rows, receipt and outbox. Each of ten insert boundaries is faulted, followed by whole-row comparison and a same-key retry. The customer-facing outbox-failure case also checks the review, retry and successful receipt. Local serialization applies to the participating fixture decision and reviewed transport; hosted Account propagation requires an independently agreed bound.

## Reproduction and migration preservation

Use the pinned Website commit and step order in the [CI workflow](../../.github/workflows/ci.yml). Prepare with `local/practitioner-schedules/prepare.mjs <website-checkout> <stack> --through-m42`, run the populated M4.3 rehearsal and engine regressions, then `node local/published-catalogue/acceptance.mjs <stack> --edge`. The Edge option uses installed Microsoft Edge and the pinned Playwright Core 1.56.1 in `.tmp/edge`. Run `engine-parity.mjs <stack> --published` and local security advisors last. Startup is restricted to the disposable project and loopback. Browser screenshots are written to ignored `.tmp/edge-evidence`. New CI runs identify the exact source SHA in the run metadata.

The M3/M4 security and transaction regressions, populated upgrades, both differential suites, historical demo, Account compatibility, standalone database security, production route and artifact checks remain mandatory. M5.5 introduces no schema migration. M5.3 compares 41 existing relations; M5.4 compares all pre-existing columns in 48 and verifies legacy history chaining. Website owns the canonical migration ledger. The production booking route remains closed with 503, no-store and noindex.

## Verification record and performance

The final executable revision for the local HTTP and Edge evidence is `f8207a8783adc82d7aafb3afa83ec72baa29056a`. The subsequent evidence commit adds this record and the captures. The PR records its exact head and independent Linux CI run. The local environment was Windows 10.0.19045, Intel Core i5-6500 at 3.20 GHz, four logical CPUs, Node v24.17.0, PostgreSQL 17.11 and Edge 158.0.4370.33. All journeys used synthetic data on loopback.

| Full HTTP journey, one observation each | Catalogue selections | Availability | Form through review (ticket within this) | Commit | Receipt GET | Total |
|---|---:|---:|---:|---:|---:|---:|
| Named, automatically selected River studio | 81 ms | 129 ms | 296 ms (24 ms) | 105 ms | 4 ms | 615 ms |
| Same-browser repeat, No Preference, hidden assignment | 55 ms | 76 ms | 323 ms (11 ms) | 123 ms | 4 ms | 581 ms |
| Fixed multi-location service, selected Online studio | 67 ms | 115 ms | 290 ms (24 ms) | 101 ms | 4 ms | 576 ms |

Each protected write succeeded on its first attempt. Stage values are individually rounded. Full journey duration excludes post-response database assertions and human think time. This sample is too small to estimate a journey p95. In the clean replay, 30 warmed service catalogue reads had median/p95 **31.1/45.6 ms**, with form context at **2.9/5.1 ms**. Seven warmed 20-Staff advisory reads per selection measured **53.4/55.9 ms** named and **131.1/155.4 ms** No Preference. Public request outcomes during operator create, move and cancel competition took **100, 202 and 142 ms** respectively. The cancellation competitor returned stale capacity. Of three scarce public requests, one committed and two returned stale on their second attempt. Three identical submissions returned one receipt on attempts one, two and two. These small races recorded zero unexpected failures and zero exhausted retries.

The **full original No Preference** workload remains blocked at approximately **3.8 seconds p95 with 20 eligible Staff**, **10/14 timeouts at 50** and **14/14 at 100**. **Same-tenant write contention** remains blocked at **12/40 committed and 28/40 exhausted retries** with ten concurrent independent requests. These are different workloads from the bounded advisory reader and three journey samples. [M3 performance](m3-performance.md) · [M4 contention](m4-performance.md)

The Windows run passed typecheck, lint, 746 application tests (744 baseline plus two), three Account compatibility checks, 720 demo comparisons, production build/fixture scan and built route smoke. The local pinned replay passed 80 M3 scenarios, 7/14/9 M4.1–4.3 scenarios, eight M4.4 integration groups and both 19-case parity comparisons. The populated M4.3 upgrade preserved 30 Appointments, 38 history rows, 20 each of operator receipts, Participants and outbox events, and seven dated revisions. The 46/13/12 M5.1–3 groups, private-domain proof, M5.4 writer/rollback tests, five original deterministic and seven original HTTP lifecycle cases all passed. Added HTTP cases checked expiry with conclusive evidence versus orphan recovery, repeat versus unresolved/replay, a real outbox rollback and retry, revoked repeat authority, dependent choice preservation and the supported second booking. Local database advisors returned no findings at the configured threshold. The standalone Auth/PostgREST regression and its authenticated workspace restart proof are separately covered in GitHub CI.

Desktop **1280×860** and mobile **390×844** completed named and No Preference bookings. Both revisited an original receipt after an authenticated cancellation, navigated an unavailable receipt lookup, and used the deliberate repeat action. Desktop also exercised a stale start and duplicate keyboard/HTTP submission. Mobile recovered a dropped response after restart with a missing draft and revoked new-booking authority. Both reported zero overflow and uncaught page errors. [Recorded loopback output](evidence/m5-5/acceptance-output.txt) · [Desktop historical receipt](evidence/m5-5/desktop-historical.png) · [Mobile repeat confirmation](evidence/m5-5/mobile-repeat.png) · [Mobile recovery state](evidence/m5-5/mobile-status.png)

## Hosted release blockers

| Dependency | Proposed owner | Evidence required before hosted approval |
|---|---|---|
| Canonical migration adoption and PR #37 reconciliation | Website DB owner and Reserve | One reviewed forward ledger and populated staging replay, explicit registry and rollback plan. |
| Publication generation, active tenant and readiness | Website + Reserve | Audited release/withdrawal, source and terms readiness for the exact business. |
| Transactional Account subscription / free pilot | Account + Website | Verified organisation/business binding, shared commit coordination and measured, agreed revocation latency. |
| Customer, grid and capacity source provisioning | Reserve + tenant operations | Trusted setup and monitoring for real Staff, timezone/grid, exceptions and all required busy feeds. Location, Resource or external allocations require their own validated contracts before use. |
| Dedicated HTTPS, Secure cookies, browser recovery and incident support | Platform operations | Approved origin, restart/failover exercise, bounded durable recovery and support after credential loss or expiry. |
| Distributed session/admission and privacy | Platform security + privacy owner | Multi-instance concurrency/rate evidence, retention/erasure policy, restricted logging and redaction. |
| Full No Preference latency and tenant write throughput | Scheduling/DB engineering | Reproduce then remediate the original workloads and pass independent load acceptance. |
| Customer-facing terms and pilot scope | Product + tenant owner | Approved prices, policies, contact instructions and separate on-behalf authority if required. Separate VVB/publication approval. |

Every row blocks hosted release for its applicable scope. No real tenant or customer was used.

## M6 local handover

1. Build the authenticated shell on the M2 Reserve OAuth/session, approved-client and tenant Membership checks. Entitlement supplies product access only. Resolve the active business on the server.
2. Build Today and Calendar/Agenda on tenant-scoped Appointment projections. Extend a read projection under review where the bounded detail API cannot supply an agenda. Represent dragging and editing as provisional until the server returns the committed revision.
3. Reuse M4 creation, detail, reschedule, cancellation, status and separate confirmation operations. Supply the expected revision and a stable per-operation request key. Re-read on conflict and reconcile unknown results. Show the actual operator and retain immutable public origin.
4. Scope Clients to authorised people-context/Participant access. A booking-time communication destination and historical consent cannot serve as current marketing permission or verified Customer identity.
5. Reuse the M2 Service, Staff, eligibility and Location settings and M3 availability/exception contracts. Add Resource UI only with accepted authority. Defer publish/billing decisions to Website/Account.
6. Acceptance requires VVB-equivalent synthetic staff to complete normal daily work without database consoles. Reserve the large roster and same-tenant load remediation as separate workstreams. This package hands over contracts and evidence only.
