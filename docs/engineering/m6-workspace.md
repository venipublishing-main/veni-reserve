# M6.1 authenticated business workspace

The workspace uses the existing confidential Reserve OAuth flow, its sealed browser cookie and the M2 write operations. This candidate starts at the accepted local M5.5 commit `5c74800f5c8ec3afa0b74c0ecf4ba255d2b27e2e`. Website owns the shared migration ledger and environment-specific client approval. The candidate adds one read RPC, one restricted executor and two SELECT policies. There are no new domain tables.

## Entry and authority

`/app` selects a sole authorized business or offers an explicit choice. A verified account with zero eligible memberships can start business setup. Creation uses the existing browser receipt and the database bootstrap transaction. A deliberate new request is required for a separate business. The settings and customization entry aliases use the same selector.

`/app/tenants/{uuid}/{page}` requests exactly one business. Implemented destinations are overview, settings, locations, services, staff (including eligible relationships) and customization. A valid deeper URL works after sign-in. The existing allowlisted OAuth return paths remain in force. A signed-out user arriving at a tenant-specific URL returns through the workspace entry and may reopen the link.

The loader checks Auth, the live Reserve session and verified confidential client. Every application data request repeats this check. The workspace RPC additionally requires the registered approved client and live OAuth consent. An active membership possessing `tenant.read` can see the business identity. Role names never select pages. SETUP and ACTIVE can enter their permitted operations. Canonical identity RLS permits a minimal lifecycle explanation for SUSPENDED and ARCHIVED. Profile data and capabilities are empty there. Revoked memberships disappear. Unknown and foreign selectors both return 404. A known unauthorized page returns 403. An upcoming page with the corresponding permission returns 404. A failed authority dependency returns 503.

`reserve_workspace_context(target uuid default null)` projects authorized choices (ID, display name and lifecycle) and at most one selected identity with timezone, locale, currency, staff plural and capability codes needed by this shell. The restricted NOLOGIN/NOBYPASSRLS executor has column-specific SELECT and no writes. Both functions fix their search paths. Application JSON is projected again before serialization. Names and timezone may be absent during setup. An unconfigured business uses a short ID for identification. M2 currently supports the staff terminology pair. Route identifiers stay canonical.

Business settings and Locations editors require settings management. Service and Staff editors require their read and manage pairs. Scheduling relationships additionally require the Services pair. Private Theme editing requires read and edit. Underlying M2 RPCs retain their independent operation-specific checks, optimistic revisions, audit and lifecycle semantics. Reception and own-scope Staff can see operational context without reading private configuration. Future destinations are marked Upcoming only when their corresponding read capability exists.

Account remains authoritative for authentication, product admission where supplied by the shared session contract, and all commercial entitlements. There is no separate accepted private-workspace subscription decision in the pinned M2 contract. The M5 publish entitlement governs publication. An absent workspace client approval denies context to every tenant. No client-side license flag or fallback grants access. Hosted adoption needs Website confirmation of the production Account contract.

## Document and write lifetime

Switching loads a fresh protected document. The explicit target, identity and capabilities are resolved by the next loader. Retiring the old document aborts reads, rejects new work, hides the editor and leaves drafts and filters behind. Back/forward cache restoration reauthorizes. Visible pages check authority on return to the tab and at 30-second intervals. Data requests and writes always check at request time. A subject precondition prevents a stale page from sending its work as another signed-in user. Browser-only sign-out clears shared cookies and informs open tabs. Disconnect uses Veni Account.

Material changes are tracked per form. In-workspace navigation offers Continue, Discard and Save. Save submits the original editor and requires another navigation decision. Native unload receives a warning. An in-flight write pins its original business. The editor keeps a subject- and tenant-scoped pending collection marker across refresh, with no entered values or credentials. A lost response locks editing. Canonical readback shows the current revisions and requires explicit confirmation of the original outcome before editing resumes. M2 creates without receipts may require an operator to identify a saved record. The workspace never automatically repeats that write. Bootstrap retains its independent idempotency receipt.

## Reproduction and adoption

1. For the populated replay, run the practitioner-schedules CI job from M4.2 through both M5.5 comparisons. Its last acceptance script, `node local/workspace/context-acceptance.mjs <stack>`, snapshots populated relations, applies the local candidate, checks every row and exercises genuine Auth/PostgREST authority. The fixtures provision exactly one disposable client.
2. For the independent Edge run use `node local/practitioner-schedules/prepare.mjs <pinned-website-checkout> .tmp/workspace --workspace`. Start this new unlinked CLI project on loopback with the same excluded services as CI. It uses project ID `reserve_m61_local`, Auth/PostgREST port 56321 and the existing callback on port 5193. Provide Edge and Playwright Core under `.tmp/edge`, as in M5. Run `node local/shared-workspace-smoke.mjs .tmp/workspace --edge`. Screenshots are written to `.tmp/workspace-edge`. Only synthetic actors and business data are used.
3. Website must reconcile this candidate after the accepted M2–M5 chain, confirm the exact client predicate and review the capability projection before staging. Keep authorization closed during any rollback by withdrawing execution of the new workspace RPC or disabling the workspace entry. Existing tenant data and M2 revisions require no conversion.

The design follows Ledger §§16.1–6 and 16.24–25, the Milestone 6 mobile model, VR-193–200, 204–205, 211–213 and 326. The restricted read follows ADR AR-028 and AR-032–035. Desktop uses grouped navigation, tablet a collapsible menu and mobile four staged operational destinations plus More where authorized. Search, alerts and Quick Create remain future actions. Browser keyboard/focus checks do not constitute a manual assistive-technology assessment.

## M6.2 Today handover

Use a narrow date-bounded, paginated agenda read. Bind one freshly authorized tenant, its IANA operational timezone and the half-open UTC interval between successive local midnights. Bound and authorize any optional Location within the same tenant. A filter conveys neither authorization nor eligibility. Scope the Staff dimension to all or to a verified active Staff-to-User assignment. Keep own-only results unavailable until that binding is proven server-side. The M4 single-Appointment detail operation does not authorize enumeration.

Return appointment ID, revision, authorized local time display, Location, service and Staff labels, lifecycle and separate confirmation status. Preserve SCHEDULED, CHECKED_IN, IN_PROGRESS, COMPLETED, CANCELLED and NO_SHOW. Only return a minimum Customer display field with independent all/assigned customer permission. Exclude contact destinations, answers, clinical data and audit history. Reuse the scoped document lifetime, discard stale refreshes, preserve the original tenant of every write and re-read after a revision conflict. Today should prioritize the next appointments and operational exceptions. Implementation requires a separate slice.

## Independent hosted performance gates

| Workstream | Baseline | Bounded investigation and acceptance |
| --- | --- | --- |
| A. Original operator No Preference workload | About 3.8 s p95 at 20 eligible Staff, 10/14 timeouts at 50 and 14/14 at 100 | Replay complete rosters at 5/20/50/100 with the original deadline and plans. Measure repeated eligibility/occupancy work, then test set-based reads or reviewed indexes. Compare every candidate and authorized assignment against the reference. Report p50/p95, timeouts and database work separately from the M5 advisory workload. |
| B. Independent same-tenant writes | At width 10, 12/40 commits and 28/40 exhausted retries | Capture fence wait and serialization failures for disjoint, overlapping, move/cancel and resource-sharing requests. Trial narrower deterministic locking in a separate candidate. Repeat the 40-request workload and prove no double booking, stale eligibility, partial evidence or idempotency regression under competing configuration updates. |

Both workstreams require independent correctness, isolation, security and performance acceptance against their original workloads. Hosted release and pilot activation remain pending.

## M6.2 preliminary review

The shared workspace now requires `X-Reserve-Subject` on authenticated HTTP mutations, including bootstrap, new-request and browser sign-out. A missing precondition returns 428 and a different subject returns 403. For ordinary operations the server first verifies the live Reserve session. For browser-only sign-out it verifies the subject of the sealed origin-bound cookie so Account availability cannot prevent a local sign-out. A rejection leaves the browser's session and bootstrap receipt intact. Reads retain the optional consistency check. Clients obtain their own subject from the verified workspace session. The standalone M2 harness and the existing database RPC contracts have their original interfaces.

The periodic and visibility-triggered authority read replaces the entire authorized choice list, selected display fields, terminology and lifecycle from the server. Changing a name, adding or withdrawing a different business, or gaining a capability keeps the active editor mounted. Losing active authority retires the document. Each in-flight or uncertain write remains associated with its original business and subject.

Today development is paused at the preliminary security review gate. Website and Account engineering must review how the shared workspace enforces product admission within configuration-write transactions. This preliminary patch adds no migration or agenda endpoint.
