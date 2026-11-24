# M5.1 published catalogue

This is the M5.1 baseline. The current local date and time flow, verification commands and limits are in the [M5.2 advisory availability handover](advisory-availability.md).

## Scope and review baseline

The customer journey ends at a verified Service, Location and named Staff or No Preference choice. It runs on a separate loopback HTTP listener against a disposable PostgreSQL/Auth/PostgREST stack. The public site and the historical Playground have no dependency on that listener. The standalone site's booking gate serves HTTP 503 with `Cache-Control: no-store` and `X-Robots-Tag: noindex, nofollow`.

The baseline is [M4.4 PR #51](https://github.com/venipublishing-main/veni-reserve/pull/51) at `6d1c73ca0ccd809fa0a12b7762c485caaec5a01e`. The product decisions in Ledger §12.12, §15.1–15.7 and M5, the Architecture Decision Register, the [M3 acceptance record](m3-acceptance.md) and the [M4 acceptance record](m4-acceptance.md) govern this slice. The future canonical route is `booking.venireserve.com/{business-slug}`. Locally, use `/catalogue/alder-clay`. The selected slug, verified by the server and uniquely bound in PostgreSQL, determines the business. Hostnames, headers and query parameters cannot grant publication.

## Who can authorise a read

| Authority | Decision made for each successful request |
| --- | --- |
| Reserve lifecycle | Resolve a unique, explicitly reviewed slug to exactly one ACTIVE M2 Tenant. |
| Reserve publication | Match the approved local publication UUID and business-profile revision. Every dependent request includes that UUID. Withdraw the whole publication in the transaction of any profile, Service, Location, Staff, eligibility or lifecycle change. |
| Veni Account | Call `reserve_internal.account_publish_entitlement(target uuid)` for that business. Require the exact business ID, product `reserve`, capability `publish`, basis `subscription` or `free_pilot`, finite `valid_from <= decision_time < expires_at` and null `revoked_at`. Account verifies the organisation-to-business binding. |
| Projection | Read the published M2 graph under one database statement snapshot. Revalidate every selection, including automatic location and hidden-candidate eligibility. Apply strict DTO and size checks before serving the page. |

Decision time is the database wall clock on the current read. The database checks expiry again before returning. Every navigation makes a fresh decision. The application admits no cached positive decision, imposes a 1.5-second upstream deadline, and asks the browser to revalidate history restores. A committed withdrawal or revocation is effective at the next fresh statement snapshot. An in-flight request may finish against its starting snapshot. A page already delivered cannot be retracted. Proposed hosted requirement: Account must provide a strongly current decision per request, or Website and Account must approve an explicit bounded propagation SLA and a test for its worst case before exposure. No upstream SLA has been verified. Future availability and commit must check publication again.

### Reconciling PR #37

The [reviewed onboarding migration](https://github.com/venipublishing-main/veni-reserve/blob/756e25a8919eae41964ece4e836388fa0dbd3a8a/integration/veni-publishing/supabase/migrations/20261119075047_reserve_shared_onboarding.sql) checks the Reserve OAuth client, live session, consent, active owner, configuration review key and Account decision. Its `pending_entitlement` and `activated` decisions concern onboarding. Its configuration review key covers profile, locations, services, people, links and onboarding revision. An old activation alone cannot authorise a customer request.

Website owns reconciliation into its canonical forward migration ledger. Bind the confirmed business to the exact M2 Tenant and verified organisation, provision the correct environment-specific Reserve client, preserve the owner/session checks for management, and use the single Website-owned seven-column decision adapter. Preserve the confirmed M2 policy and revisions. Introduce a reviewed live publication generation and unique slug with atomic withdrawal or replacement. Agree how edits leave a previous immutable live generation available if required. Require separately approved Theme assignment, readiness, revocation semantics and release authority. Veni Account owns subscriptions, discounts, pilot grants, expiry and revocation.

The accepted baseline has no operational catalogue publication record. The guarded fixture installs one private approval binding per synthetic tenant. The local approver locks the source tables while choosing a fresh version, and the triggers withdraw that version on edit. Draft rows never become public through an edit. This conservative withdrawal policy can interrupt discovery until another synthetic approval. The fixture creates an empty adapter only in a fresh database, refuses a collision and supplies synthetic decisions through privileged test setup. Exporting the fixture SQL to the canonical ledger would create a competing adapter. Website should adopt the read contract against its own decision and publication generation. There is no hosted migration candidate to apply from this directory.

## Customer contract

Successful JSON has `version`, `business`, ordered `services` and `selection`. Dependent stages may add `locations`, `staff` and `noPreference`. The examples below name fields from the DTO. Optional fields are omitted.

| Part | Published fields and rules |
| --- | --- |
| Business | `name, locale, timezone, staffSingular?, staffPlural?`. Profile revision and tenant identity stay private. M2 has no separately approved public contact or business description on this path. |
| Service | `id, name, description?, category?, minutes?, price?`. Require active, public, online-bookable. Fixed display uses integer minor units and effective currency. Hidden price omits the entire object. An enabled, non-vetoed differing Staff price makes the display “Price on request”. A differing duration suppresses the fixed minutes. These are introductory terms. |
| Location | `id, name, kind, description?, timezone`. Require active, public and an enabled Service–Location link. Retain physical, virtual, mobile and other delivery contexts. Zero choices stops the flow. One is resolved automatically and carried into subsequent links. Multiple require a choice. |
| Named Staff | `id, name, bio?`. Require active, online-bookable, public and an explicit public display name, enabled Staff–Service and Staff–Location edges, and no online veto. An internal name is never a public fallback. |
| No Preference | A boolean reports whether any eligible person has opted in. Submission carries `mode=NO_PREFERENCE`, Service and Location. Hidden people may participate only through explicit eligibility. The response supplies no hidden identity, total or assignment. |
| Branding | The M2 `published_theme_assignments` pointer is reserved and closed. Use the synthetic default stylesheet and a monogram derived from the displayed name. Private editable Themes, revision contents, assets and storage URLs have no path to this reader. |

Every selected identifier is scoped by the resolved business and its parent choices. A stale generation or invalid context returns the same unavailable response as an unknown slug. The catalogue does no availability enumeration. The request limit is 512 characters. The whole publication is unavailable beyond 64 rows per entity type or 512 eligibility edges. These are conservative local limits across all rows, including hidden records. Lists have stable sort keys. The service does not truncate rosters or emit misleading partial results.

The page process uses only the disposable publishable key. Query parameters cannot change its upstream origin or credentials. Read permissions consist of one local invoker RPC and one fixed-search-path definer owned by a non-login, non-bypass-RLS reader with column grants and publication-bound policies. A separate non-login invalidator owns the withdrawal trigger. Private schemas are excluded from PostgREST exposure. The reader has no Appointment, membership, Theme or billing permissions. Fixture preparation and the browser process run separately from the read listener.

## Verification and reproduction

Use a fresh M4.4 disposable stack prepared by the pinned `practitioner-schedules` workflow, including the populated M4.3 lifecycle upgrade. Run the following from the repository root. The installer checks the local project, API origin and Docker project label. The catalogue suite seeds two synthetic M2 businesses through actual Auth and PostgREST. It leaves the published Alder Clay Studio fixture available for manual and browser review until the stack is stopped.

```sh
node local/published-catalogue/acceptance.mjs .tmp/stack
npm install --prefix .tmp/edge --no-audit --no-fund --ignore-scripts playwright-core@1.56.1
node local/published-catalogue/browser.mjs .tmp/stack
node local/published-catalogue/server.mjs .tmp/stack
```

The browser runner uses installed Microsoft Edge, writes six screenshots to `.tmp/edge-evidence` and checks keyboard focus, accessible names, desktop and mobile layout, service changes, zero/one/multiple locations, named and automatic selection, browser back, unavailable state and uncaught page errors. The separate built-site smoke test covers the 503 response including headers and the 404 on the synthetic path. The artifact check scans both client and server output. The CI database job independently exercises the unchanged operator writers, Auth boundaries and fixture hygiene. The combined-ledger job runs the published-projection suite after M3/M4 and measures end-to-end loopback HTTP latency with a fresh authorization decision on each read.

### Local evidence, 24 November 2026

The fresh 20-migration ledger passed 46 catalogue acceptance groups. The security advisor returned zero findings. Edge 158.0.4370.33 passed at 1280×860 and 390×844, including a visible 3-pixel keyboard focus outline and zero uncaught page errors. The built artifact check examined 35 client files and six server files. The HTTP smoke test observed the production gate status and both response headers.

| Synthetic request | Median | p95 | JSON bytes |
| --- | ---: | ---: | ---: |
| Business and services | 25.7 ms | 35.1 ms | 854 |
| Service with two locations | 22.6 ms | 30.8 ms | 1,154 |
| Sole location and staff | 19.5 ms | 45.7 ms | 1,228 |
| No Preference selection | 23.1 ms | 32.4 ms | 1,251 |

Each row measures 30 sequential reads after five warm-ups on the Windows loopback stack. The fixture contains three services, two locations, one named tutor and a hidden participant. Results describe that workload only. The full application suite passed 704 tests, shared Account compatibility passed three tests, 720 historical demo comparisons matched and all 19 M3/M4 differential cases matched.

## Handover to M5.2

1. Carry only the published slug and generation, Service and Location selection IDs, and either a named Staff ID or the No Preference mode. Re-run M5.1 validation and Account authority at entry. A stale generation returns an unavailable selection and a route back to the fresh service list.
2. Resolve the current operational grid, notice/horizon, Location timezone, Staff-local schedules, dated exceptions and effective terms server-side. Validate DST gaps/folds and bounded local dates. Begin with one local date per request, cap any extended range before evaluation and enforce a total work and time budget.
3. Read canonical Appointment occupancy, including buffers and half-open intervals, and the exact consumed Staff, single-capacity Location and required Resources. Require complete, tenant-bound, fresh external calendar and capacity-source data for subjects which declare those dependencies. Reject incomplete or stale prerequisites.
4. Return only customer-selectable timestamps and delivery timezone context. Keep assignments for No Preference, counts, identifiers for other customers, private errors, provider references and busy spans internal. Apply rate limits per requester and business, concurrency limits, observability and load tests before public exposure.
5. The availability reader is advisory. A displayed time does not reserve capacity. A later authorised writer must independently recheck publication, entitlement, choice, time and capacity inside its protected commit. Public principal, customer privacy, duplicate handling and anti-abuse decisions remain separate.

Two release blockers remain under the [M4 performance assessment](m4-performance.md). The earlier full No Preference day projection reached about 3.8 seconds p95 at 20 practitioners, timed out in 10/14 runs at 50 and 14/14 at 100. Same-tenant independent booking contention committed 12/40 and exhausted retries in 28/40 at concurrency ten. Catalogue timings measure a different query. Operational adoption, public availability, customer capture, public writes and VVB activation require separate review and approval.
