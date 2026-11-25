# Reserve product admission in shared database transactions

## Review baseline

Reserve PR #58 is pinned at `e50708c93f830b17a79dae3b9f824d8a52c4cb50`. Website main at `d48db87d43635b76f18154aef7becdfc1a75dfdf` has the same eleven migration blobs as the previous pin `aac1382f41dfb1e7bb8bf11d5ee1f74a6700d274`. Website owns the canonical ledger and the confidential client registration for each environment.

The installed M2 settings wrapper checks the Account session. Its delegate checks canonical claims, membership, lifecycle and settings authority. Neither definition consulted Reserve client approval. The replay checks the pre-upgrade settings delegate fingerprint against the inspected Website source. The baseline finding is supported by source and database definitions. A successful write following withdrawal on the unpatched database was not tested or observed.

## Admission contract

PostgREST verifies the bearer token. Every scoped database operation resolves the existing M3 `reserve_internal.schedule_actor()` in its own transaction. Its result binds the Account subject to the live provider session, the session's actual confidential, undeleted OAuth client, the matching token client and current user consent. The client must pass the Account-owned `schedule_client_approved(uuid)` predicate. An empty approval set denies access. Previously returned workspace context, a client name, browser state, a user-supplied ID and commercial subscription status supply no product authority.

Admission establishes the actor. Existing tenant and capability checks authorize the specific operation. Bootstrap is the intentional exception to pre-existing membership. It creates the SETUP tenant and its owner atomically and binds the durable request receipt to that actor. Entitlement, publication and staff identity continue to have their own contracts.

| M2 family | RPC suffixes following `public.reserve_` | Authority retained after admission |
| --- | --- | --- |
| Setup | `bootstrap_setup_tenant`, `list_setup_tenants` | Bootstrap request ownership and replay checks. Listing requires active membership, SETUP/ACTIVE and tenant.read. |
| Business settings | `read_tenant_business_settings`, `save_tenant_business_settings` | tenant.settings_manage, tenant lifecycle and strict canonical/legacy claim agreement. |
| Private theme | `list_tenant_themes`, `read_tenant_theme`, `read_tenant_theme_revision`, `create_tenant_theme`, `save_tenant_theme_revision` | themes.read for reads and themes.edit with read access for changes. |
| Location | `list_tenant_locations`, `save_tenant_location` | Existing locations read/manage permissions. |
| Service | `list_tenant_services`, `save_tenant_service` | Existing services read/manage permissions. |
| Staff | `list_tenant_staff`, `save_tenant_staff` | Existing staff read/manage permissions. |
| Staff eligibility | `list_tenant_eligibility`, `save_tenant_eligibility` | Staff and service read permissions, both manage permissions on writes and the existing tenant-specific link validation. |

The 16 public wrappers delegate to restricted functions in `reserve_internal`. Each delegate enforces admission even when called directly with SQL EXECUTE privileges. The invoker setup list is the seventeenth operation and filters in its own query. M2 storage is private, protected by RLS and executor grants. Existing executors remain NOLOGIN without BYPASSRLS. The migration grants the six executors and the authenticated invoker permission to obtain only their own admitted subject or NULL. Auth table and approval-predicate privileges remain private.

The shared identity lookup, Account profile, consent UI, disconnect operations, Arcana journal and M1 RLS-filtered tenant/membership/role queries have a broader Account contract. Their definitions and grants are outside this change. M1 metadata visibility is a separate policy decision. Review of Website main identified the seven families as Reserve configuration operations. Website's historical M2 fixtures exercised them with first-party signup tokens. A Website screen intentionally needing one of these product operations would need its own explicit, reviewed integration. Website should confirm consumers before adopting this change.

## Visibility and concurrent withdrawal

The cutoff is the PostgreSQL snapshot used for the admission decision. A withdrawal committed before a new operation starts denies that operation, even with an unexpired token or previously successful context read. The same applies to committed session and consent revocations visible to the actor lookup. A statement or serializable transaction already using a snapshot that sees approval can complete and be ordered before the withdrawal. There is no promise to cancel in-flight transactions or undo committed changes. Every retry is a new authorization decision. This preserves existing isolation and revision-conflict behavior without adding cross-tenant locks.

## Migration and rehearsal

`20261125030438_reserve_m2_product_admission.sql` is an additive Website integration candidate dependent on the nine canonical M2 migrations and the M3 actor. It checks the exact signatures and normalized body fingerprints of all 17 reviewed operations, then replaces their actor expression inside the existing definition. The settings delegates also retain the M2 claim-consistency check. A differing source definition aborts the transaction for manual reconciliation. DDL membership uses the same temporary postgres grants as Website M2. The replay compares function identities, owners, ACLs, volatility, security modes, configuration and role memberships across the upgrade.

The `practitioner-schedules` CI job runs `local/workspace/admission-acceptance.mjs` after the populated M6 workspace replay. It compares table counts and complete row digests, then exercises genuine loopback Auth/PostgREST tokens. Its approval fixture changes committed data independently from the settings call. It compares the entire settings and history records, checks a successful revision after reapproval and exercises the private delegates under the authenticated SQL role. Only the test database contains the approval fixture.

The Website compatibility job runs its pinned conversion, consent, discovery, catalogue and theme suites on their expected M2 baseline. After upgrading that populated database it verifies the Website profile, Arcana journal and other-user isolation alongside an approved Reserve Worker. The Website disconnection browser suite runs in its original, separate Worker/Auth environment. Local Edge acceptance uses `local/shared-workspace-smoke.mjs <disposable-workspace> --account-compat --edge` with the Arcana pilot migration installed. These environments use synthetic accounts.

## Integration decision for PR #58

1. Keep #58 pinned and the remediation PR in draft for independent Account and Reserve security review. Review the M1 metadata boundary, M2 callers and overlapping-transaction semantics above.
2. Website must integrate the reviewed M3 actor prerequisite and this correction once in its own forward ledger. Compare function fingerprints against its final ledger and reconcile any divergence before assigning the canonical migration version. The candidate cannot be applied to Website main by itself.
3. Wire the single existing approval predicate to the Website-controlled environment-specific confidential client registry. The Website #35 onboarding registry is a pending integration option. Coordinate with its owner and verify that an empty registry denies, provisioning admits only the intended client, and committed removal denies the next operation. Keep entitlement and any Auth-hook release on their separate gates.
4. After independent acceptance, align #58's replay with the approved canonical Website commit. If Website includes this SQL, remove the duplicate local replay step and test the transition from its previous canonical pin. If dependency branches are being restacked before Website adoption, explicitly take the reviewed remediation commit onto #58 and retain a single candidate in the replay. Rerun the populated replay, direct denial matrix, Website suites and Edge workspace journeys against the resulting head before resuming M6.2.
5. If a rehearsal fails, discard only the disposable stack. For any separately approved rollout, pause affected Reserve operations or withdraw the client and verify denial before forward repair. Reverting the guarded delegates would reopen the authorization gap. Database adoption and the unrelated Website authentication release require their own approvals.
