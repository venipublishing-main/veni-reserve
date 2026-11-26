# M6.4 preliminary security review

This document records the preliminary review at version 34. The [resumption record](m6-4-appointment-detail.md) covers versions 35 and 36, the final Staff-link correction and Appointment detail. The accepted M6.3 base is `5236583f6425fe55b2e6b17909d8566830d56347`. The Website dependency is `6678951395e3fec86b5eaf8103df342cbd1ee57d`.

## Findings and correction

The version-31 creation delegate retained in version 33 did not record a manager decision key. It considered only current membership, Staff status and uniqueness among open assignments. After permanent withdrawal and reinstatement, an uncertain manager retry could create another assignment ID and restore the recipient's own-scope access. The original manager still had to satisfy current management permissions. The consequence concerns the recipient's authority over practitioner appointments and independently permitted customer names.

The populated version-33 ACL comparison also found that the private Calendar delegate retained PostgreSQL's default `PUBLIC EXECUTE`. The private Today and legacy Staff-link delegates on the accepted base had the same grant. Their public wrappers were authenticated-only. In the inspected local database, anon and service_role lacked private-schema usage, and the functions still checked the Reserve actor. The evidence establishes an excessive grant. It does not establish an unauthorized data read.

Version 34 makes keyed establishment the only creation path. The Worker rejects an unkeyed create with HTTP 422. The database rejects it independently in the original delegate, and the insert policy requires a key. The manager must retain one UUID per explicit establishment decision and reuse that UUID to reconcile an uncertain response. Exact-ID revocation works for historical and keyed assignments. A stale ID returns a conflict. Existing establishment and withdrawal records retain their original attribution.

Version 34 also applies the intended ACLs while the migration user can act for the dedicated function owners. The three private delegates grant execution to authenticated callers and retain their actor and tenant checks. The temporary migration memberships are released in the same transaction.

## Website adoption runbook

| Version | Website-owned adoption action |
| --- | --- |
| 31 | Inventory existing assignments and confirm access to the authorized manager workflow before scheduling the upgrade. |
| 32 | Every open version-31 assignment, including a temporarily suspended one, is retired with reason `upgrade_reverification`. Preserve the historical IDs and establishment evidence. A manager must verify each intended Staff and member pair and explicitly re-establish it with a fresh decision key. Reinstating a member alone cannot restore access. |
| 33 | Install Calendar after the lifecycle migration. Verify tenant-wide access and the expected own-scope denials. |
| 34 | Require keyed establishment and correct the private function ACLs before reopening Staff administration. Verify exact-ID revocation, authenticated-only execution, and active assignments with their managers. |

The database reads the authorization snapshot for the current transaction. An already-running read may complete on its original snapshot. Subsequent transactions observe committed withdrawals. A writer that receives a serialization failure did not commit; repeat a withdrawal through its normal authorized operation and verify the result. Keep the authorization corrections in place during an application rollback. A client rollback requires Staff creation to remain disabled until the client can send durable creation keys.

## Acceptance evidence

The historical job first runs its independent admission and populated version-31 rehearsals. It then creates four synthetic assignments across two businesses with separate practitioners, canonical visits, participants, settings and related records. Version 32 is checked against the exact historical assignment rows and row digests of unrelated relations. Tests exercise suspended and reinstated membership, owner/Staff reads, replaced IDs and stale revocation. Version 33 is checked against all populated rows, functions, owners, ACLs, policies and memberships. The historical delegate discrepancy is separately identified; final acceptance requires the corrected privileges on all three delegates.

The contention test observes a real PostgreSQL lock wait on two independent connections for each ordering of creation against membership revocation and Staff archive. It checks database evidence, failure or retry semantics, subsequent own-scope denial and the legacy response after reinstatement. Acceptance uses synthetic identities and disposable databases. Website owns the canonical migration decision.

## Independent review

Independent review accepted this preliminary remediation subject to the withdrawal-first lifecycle check. The resumption record contains its correction, field-disclosure matrix, operational history, browser journeys and performance measurements. The original No Preference latency, same-tenant booking contention, manual assistive-technology assessment, production Account integration, hosted migration adoption and VVB activation gates remain separate. The preceding engineering record retains the Windows timeouts, 57 standalone informational advisor findings and the corrected Calendar custom-role reload behavior. [M6.3 engineering record](m6-operational-calendar.md)
