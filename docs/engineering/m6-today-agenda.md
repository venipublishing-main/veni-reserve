# M6.2 Today dashboard

**Review baseline.** This slice follows Reserve `972deef2d0fb72431c2934f020feef6846187cdf` and Website `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The M6.1 selector freshness and subject precondition remain in force. The Today destination uses the protected workspace document, its verified subject and explicit tenant. [Master Product Ledger, §16 and Milestone 6](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) · [Decision Register](https://docs.google.com/document/d/1PJb19Gw-DSyJxUWBzVf0L0GXkSZe6vKQkisdn-Kpq8Q/edit) · [Workspace handover and 30-version inventory](m6-workspace.md#integrated-reserve-resumption-review)

## Agenda authority and contract

`GET /api/workspace/tenants/{tenant}/agenda` sends the caller’s verified Reserve token to the read-only `reserve_today_agenda` RPC. Database admission, active tenant, active membership, `tenant.read` and appointment permissions are evaluated again in that statement. The reader has NOLOGIN, NOBYPASSRLS, fixed search path and column-specific grants. Only the authenticated role can call the exposed RPC. The Worker validates and projects its response before returning a private, uncached document.

- `appointments.read_all` allows the selected business. `appointments.read_own` limits every result to the caller’s actively linked practitioner.
- `customers.read_all` permits the primary participant’s given name on authorized appointments. `customers.read_assigned` permits it only for the caller’s own linked practitioner, including when the caller can see other appointments. A legacy booking without a profile has no customer field. The DTO omits customer identifiers, contact destinations, clinical data, notes and answers.
- Appointment names, revision, service times, six lifecycle states and independent confirmation are read from canonical records. A cross-midnight service is included whenever its service interval overlaps the local day. Buffers do not extend its display time.
- The database supplies the current date in the canonical business timezone. The optional `day` parameter pins pagination. Day boundaries use the first occurrence of successive local midnights, including repeated midnight and DST gaps. A wholly skipped date is empty.
- The views are `agenda`, `upcoming` and `attention`. Upcoming includes future scheduled starts that day. Attention includes a declined confirmation on a scheduled or checked-in visit, or a scheduled visit whose start has passed. These filters run before pagination.
- An optional location must belong to the tenant. Own-scope callers may filter only a location with an assigned visit on that day. The picker offers locations on the current authorized page. Every page contains at most 25 rows, ordered by `(start_ms,id)`. The 26th candidate indicates more. Next-page requests carry both keys and the date. Each request sees current committed data. A concurrent move can change a visit’s position. Refresh restarts at the beginning. Daily totals are omitted.
- The dashboard clears rows during refresh and after a failed read. Visible documents refresh on return and every minute. Retiring a tenant document aborts its reads. Previously rendered data cannot be recalled from a user who has already seen it.

## Staff identity and audit

M2 Staff and Reserve memberships have separate identities. The new private `staff_user_links` table references the existing Staff and membership using composite tenant keys. Partial unique indexes permit one current link per user and per practitioner in each business. A link conveys no capability. Reads recheck active Staff, membership, admission and permissions.

An operator with both `members.manage` and `staff.manage` in an active business may establish or revoke a link for **another** user via `PUT /api/workspace/tenants/{tenant}/staff-link`, backed by the authenticated `reserve_set_staff_user_link` RPC. The administrative route requires the existing subject and origin preconditions. The default Owner and Admin roles qualify. A manager must verify the intended person and select existing Staff and membership identifiers. The operation derives the acting identity from Account. It rejects self-assignment, foreign records, inactive recipients and conflicting active assignments.

To establish a link, supply `target`, `staff`, `member_user`, `revoke_link=false` and a null `expected_link`. The response identifies that assignment. Revocation requires its exact ID and both endpoints. Reassignment first revokes the old assignment and then creates a fresh one. Concurrent assignments cannot overwrite each other. A stale revocation cannot revoke a later assignment. Every row retains its original actor and time. The manager can set only the revoking actor and time on an unrevoked row. Authenticated callers have no direct table grants. Provisioning is a separate administrative operation outside the Today UI.

## Local migration and rollback

Apply the accepted 17 shared foundation versions, 12 Reserve regression versions and Website canonical admission `20261125035248` in their reviewed order. The additive local candidate `20261125063000_reserve_today_agenda.sql` is version **31**. It adds the link table, restricted execution roles and RLS policies, two invoker RPCs and three chronological appointment indexes for tenant, practitioner and location access. The query bounds its lookback by the existing seven-day maximum appointment duration. Website owns adoption and environment provisioning. [Candidate SQL](../../integration/veni-publishing/supabase/migrations/20261125063000_reserve_today_agenda.sql)

The six existing CI jobs retain the accepted baseline. The clean and browser jobs compare their first 30 versions before applying Today. M3�M6 correctness and browser suites then exercise the 31-version database, and CI compares the final installed inventory again. The historical populated-admission and Account disconnection jobs keep their original ledgers. For independent local runs, create a fresh stack directory with the accepted preparer, start its loopback project, then run `node local/workspace/install-agenda.mjs <stack>`. Run `agenda-acceptance.mjs` on the practitioner project and the shared workspace browser suite on the separate workspace project. [CI commands](../../.github/workflows/ci.yml)

If adoption is later approved and rollback is needed, restore the staged navigation and withdraw authenticated execution on both the public wrappers and private delegates. Retain link evidence and canonical appointments. Any subsequent removal of unused indexes, roles or schema is a Website-owned forward migration.

## Acceptance evidence

Genuine PostgREST reads cover Owner, Admin, Reception, Staff and a custom role with independently changed customer scope. Tests cover revocation of client, consent, session, membership and link, concurrent establishment, foreign identifiers, inactive Staff, suspended and archived tenants, response fields, lifecycle revisions, equal starts, overlap at midnight, a skipped date, and spring and autumn DST. Browser checks cover filter and view changes, a missing database dependency and recovery, an in-flight read while switching tenants, stale subjects, keyboard focus and viewport fit.

A Windows loopback rehearsal paged through **194** authorized synthetic visits. Thirty warmed first-page PostgREST reads returned 25 rows in **7,888 bytes**, with **33.12 ms p50** and **38.87 ms p95**. The authenticated function took **37.66 ms** under EXPLAIN ANALYZE. The separate ordered candidate scan used `appointments_agenda_order`, returned 26 rows and hit five shared buffers. The CI job logs both plans and its own timings. Measurements are specific to the fixture and machine.

[Desktop, 1280 × 860](evidence/m6-2/desktop.png) · [Tablet, 768 × 1024](evidence/m6-2/tablet.png) · [Mobile, 390 × 844](evidence/m6-2/mobile.png)

## Release gates and next slice

Original No Preference latency, same-tenant write contention, manual assistive-technology assessment and hosted Account/migration adoption remain separate review gates. The accepted baseline recorded one Windows 400 ms reader connection timeout and a stale fixture key after a database-only reset. Standalone advisors reported 18 unindexed foreign keys, 35 unused indexes and four RLS-enabled relations without policies, all informational. They remain targeted review items.

M6.3 should scope the read-only Calendar to a bounded date range, reuse the Staff link and independent customer projection, and measure authorization, range pagination and density before adding calendar mutations.
