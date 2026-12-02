# Tenant-managed assisted capture policies

M6.19 stacks on Reserve PR #75 at `d0121b9639eaa2f8e74946a3cc78e5f51ab19e48`. Website owns adoption of candidate `20261202140000_reserve_assisted_capture_management.sql` as version 51 after the accepted 50-version ledger. The Account foundation remains pinned at `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The Master Product Ledger calls for tenant-scoped configuration control, attributable material changes and preservation of configuration history. [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## Management authority

| Caller | Read, review, approve, withdraw and recover |
| --- | --- |
| Owner or Admin of an active tenant | Allowed with current approved Reserve client, session, consent, active membership, tenant.read and tenant.settings_manage |
| Custom role | Same checks. Explicit configuration authority suffices independently of Appointment creation |
| Reception or Staff | Denied under default grants |
| Website or sibling session, anonymous, service role, foreign tenant or revoked membership | Denied |

The existing tenant.settings_manage permission specifically covers business configuration. Permissions for recording answers or policy responses continue to govern booking. The matrix grants a route for recording the Customer’s own response. Each operator must still communicate the wording and obtain the response. The practice remains responsible for the suitability of its wording and channel.

## Review and commitment

The Settings workspace reads the live ten-route matrix and the newest 20 decisions. A proposal is the complete desired set of approved routes, in any order, with no duplicates. Review rejects unknown purpose/channel pairs, stale revisions and equivalent sets. The database returns the exact before and after sets and a keyed digest covering tenant, actor, expected revision, normalized routes and request UUID. Confirm submits that same decision.

One immutable row in capture_policy_changes records both complete sets, the resulting revision, database time, operator and membership. Its predecessor is revision minus one. The primary key serializes competing managers at the same revision. The actor-scoped request constraint supports replay. Approvals, withdrawals, their existing booking-fence triggers and the event commit in one serializable transaction. Change history contains only configuration data and operator identifiers. The existing general settings audit is keyed to unrelated business-settings revisions and cannot represent these route decisions.

The read-only receipt mode checks current management authority and the original proof, then returns the stored receipt or an explicit missing result. The browser journals the exact decision before dispatch, partitions it by subject and tenant, and preserves the key across reload and uncertain responses. Retrying a missing receipt resubmits only the confirmed decision. A later revision definitively displaces an uncommitted stale proposal.

## Booking compatibility

Existing registry rows remain approved at revision zero, with unknown historical provenance. Missing rows remain denied. No event, actor or event time is fabricated. New approvals reference their immutable event. New assisted policy evidence retains that approval reference after withdrawal. Public evidence, previously committed responses and the existing people context keep their original provenance.

When an assisted form evaluates a policy, its version includes the tenant’s capture configuration revision. A management change requires a fresh discovery and review for those offers, including after withdrawal followed by reapproval. This deliberately includes changes to other policy purposes in the same tenant. Ordinary offers and question-only form versions keep the v50 calculation. An uncommitted v50 policy offer is retired at upgrade. Committed v1, v2 and v3 receipts are checked before evaluating current form requirements.

The v50 registry triggers still update the same booking gate as the operator creation transaction. The concurrency suite holds each authoritative decision open and observes the waiting backend via pg_blocking_pids. The loser retries serialization with its original input. A booking ordered after withdrawal fails its fresh requirements check.

## Rehearsal and measurements

The populated path checks existing rows and compares function definitions, owners, grants, RLS and memberships. It seeds a v50 assisted booking and a second uncommitted offer under real OAuth, installs v51 and checks the historical receipt, old evidence and initial approved routes. The parent rehearsal retains the original v1 and v2 callers. The role and concurrency suite injects rollback faults after the event insert, registry delete and registry insert. It compares the complete configuration and verifies absence of a receipt after each failure.

Windows loopback timings below are milliseconds. The harness discarded two warmup cycles. Both approval and withdrawal cycles include a review, a stale request and a receipt lookup. Each scenario completed with zero timeouts and zero retries.

| Scenario | Measured | Median | p95 | Maximum |
| --- | ---: | ---: | ---: | ---: |
| Configuration read | 30 | 1,523 | 2,339 | 2,383 |
| Configuration review | 60 | 798 | 1,222 | 1,376 |
| Approval | 30 | 883 | 1,229 | 1,277 |
| Withdrawal | 30 | 900 | 1,356 | 1,630 |
| Stale revision | 60 | 772 | 1,209 | 1,704 |
| Receipt | 60 | 54 | 94 | 168 |

A second Windows loopback run measured the v51 booking path with two warmups and 30 requests per scenario, all with zero timeouts and zero retries. Assisted discovery took 792 ms median, 1,299 ms p95 and 2,034 ms maximum. Assisted commitment took 2,773 ms median, 6,078 ms p95 and 6,505 ms maximum. These were direct Auth/PostgREST requests. Some commitments took longer than the workspace adapter�s five-second request budget, making exact-receipt recovery relevant to the latency investigation.

The populated CI job independently measures assisted discovery and commitment after v51. The workspace job retains desktop, tablet and mobile screenshots of the exact review and checks interrupted requests, identity switching, receipt recovery and withdrawal. Commit-specific outcomes are recorded in the draft PR.

## Independent release gates

Windows booking HTTP 503, Windows Start Service timeout, contact correction and booking latency, same-tenant write contention, No Preference scaling, connected locations and shared-resource capacity, commercial disclosure, manager no-show grace settings, manual assistive technology, hosted Account integration and Website migration adoption remain open. Configurable booking admission and approval architecture, including mandatory guest abuse protection, is the recommended next functional priority following independent acceptance.
