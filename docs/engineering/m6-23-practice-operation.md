# M6.23 · Operating a synthetic private practice

This guide covers the stacked local candidate on Reserve #79, parent `ca3bab07ed1c55881c48869262ec44d6cd5210de`. The [preserved closeout audit](m6-closeout-vvb-operational-readiness-2026-12-05.md) contains the full requirement matrix, evidence classes, performance history and migration inventories.

## Prepare the local preview

A platform engineer prepares the disposable environment once. Use a clean checkout of this branch, Docker, Node and the pinned pnpm version. Obtain the Website checkout at `6678951395e3fec86b5eaf8103df342cbd1ee57d` and the Website-preview/Arcana checkout at `ae1c4929ce8d8aaa954eacfe9b4494bfb2924301`. Both are needed to reproduce the shared ledger. Use a host with free loopback ports 56320–56322 and 56331.

```powershell
corepack pnpm install --frozen-lockfile
```

The preparation command below takes the paths of those two pinned checkouts. It creates a new directory. The CLI can reuse a previously prepared disposable project after confirming its project ID is `reserve_m623_local`.

```powershell
node local/workspace/prepare-practice.mjs ../website ../arcana
corepack pnpm exec supabase start --workdir .tmp/practice-stack -x realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor
npm install --prefix .tmp/edge --no-save playwright@1.61.1
node local/workspace/practice-browser.mjs .tmp/practice-stack --preview
```

Windows uses installed Microsoft Edge. Linux uses Playwright Chromium. Install the matching Chromium binary on a Linux test host. Close the preview browser to end the session. To pause the local project, use `corepack pnpm exec supabase stop --workdir .tmp/practice-stack`. The browser launcher uses exclusive creation for temporary Worker secrets and removes its own file on normal exit. Use only the displayed synthetic workspaces for the walkthrough. The initial platform operator provisions a local approved OAuth client, synthetic identities and one ACTIVE tenant. All subsequent practice setup in the working-day journey goes through the signed-in workspace.

The existing pilot Worker session lasts at most five minutes. At expiry, sign back into Account, select the same practice and reopen the original appointment or receipt. The test launcher uses real local Account consent and the Worker callback for this step. It does not host the separate Website consent page. Production-length session usability and recovery after an interrupted operator shift need separate qualification.

## Manager configuration matrix

| Function | Delivery and operating procedure |
|---|---|
| Business name, timezone, currency and terminology | Existing settings editor. Choose Settings, enter the practice name and operational timezone, save and reload the revision. The browser rehearsal chooses a supported timezone whose desk is open at execution time. The separate authority workload uses Africa/Johannesburg. |
| Location, Service and Staff lifecycle | Existing scoped editors. Create an active Location and active Services. Enter separate duration and buffers for each. Keep public visibility and online booking off. Archive obsolete offerings and retain their IDs and appointment history. |
| Practitioner eligibility | Existing Staff editor. Add each permitted Staff/Service, Staff/Location and Service/Location relationship. Confirm the saved revisions. An active Staff record need not have a login. |
| Membership and roles | Added under Staff. Load practice team, issue a private invitation to the recipient's verified Account address and choose Reception or Assigned practitioner. Deliver the secret to that recipient privately. They open Join a practice in their own signed-in workspace. Owner/admin delegation, reinstating a withdrawn account, subsequent role changes and delivery by an email provider are deferred. Check the role and recipient together before acceptance. |
| Verified link and correction | Added manager interface for the existing Staff link decision and receipt. Verify identity with the person, choose the specific member and Staff record, check the pair, then confirm. Withdraw an incorrect link before verifying its replacement. |
| Working week, breaks, absences, closures, extra availability | Added under Settings → Practice scheduling. Choose Staff, Location and Service. Load the week, enter local intervals and save. Choose the local date for a dated change. The lower list allows withdrawal. A blank weekday is closed. Practitioner and Location timezones can differ. |
| Notice, horizon, no-show grace | Added manager controls over existing revisioned defaults. Load booking limits, enter notice in minutes and horizon in days, save, then set and save grace in minutes. A concurrent edit requires a reload. |
| Grid, attendance and capacity | Added. Manager identifies mandatory dependencies. The grid and external diary apply to a practitioner, Location hours and capacity apply throughout that Location, and equipment requirements and attendance confirmation apply to the Service at that Location. Confirming a dependency is unnecessary is an operational assertion by the practice. Leave a required source enabled until a connected provider is qualified. |
| Questions, policy wording, assisted recording | Added restricted wording editor for an active internal Service. Choose the practice booking-contact format, save a short-answer question or a policy revision, and choose whether the response is required. Existing assisted-capture settings separately authorize specific policy purposes and channels. Existing responses retain their recorded revision. Advanced question types and changes to an established contact format are deferred. |
| Public suspension and service admission | Existing booking-admission editor. Set the business to Staff only and suspend all public submissions. Review and confirm. Operator named booking uses current operational eligibility; publishing and guest submission remain independently gated. |
| Affected appointment queue | Deferred. Saving an absence or closure does not move, cancel or erase existing appointments. The manager and desk must review Calendar for the affected date, practitioner and Location, record which customers need contact, agree a replacement or cancellation, then verify each outcome. An automated impact list and communications tracking are outstanding. |
| Connected rooms, equipment and external diaries | Blocks any dependent live Service. The candidate stores declarations in the existing operator source-policy tables. Required inputs fail closed. A connected resource needs an owner, authoritative occupancy feed, transactional capacity allocation, freshness/revocation rules and recovery proof before use. |

## Human acceptance script

Use two separate reception sessions and a manager session. Use synthetic names and addresses. The real practice manager and receptionist should work from these steps, record any point where they needed help, and sign separately for keyboard use, readability and assistive technology.

1. As manager create the main practice location, two internal practitioners, an examination and a shorter fitting with a buffer. Assign fitting to one practitioner only. Invite two receptionists and an assigned-only practitioner. Verify the practitioner's identity before linking the Staff record.
2. Enter and reload the working week, lunch break, grid, notice, horizon and grace. Add an absence, an extra working period and a future Location closure. In the representative practitioner-only case explicitly confirm every additional source is unnecessary. For a Service that needs equipment, select Required and demonstrate that the desk cannot book it.
3. Record the words to read to a customer and choose the allowed capture channel. Enable attendance confirmation where needed. Suspend public submissions. Sign in again and verify the saved details.
4. Reception opens Today and Calendar for this practice. Register two family members sharing a contact and a third customer with a unique contact. Search by the family contact, distinguish the two profiles, correct one and verify the other still has the original value.
5. Select an internal Service, Location, practitioner and date. Read the current policy and record the customer's own response. Review the service, person, start and duration, then confirm once. If the response is interrupted, use Check booking receipt. Match the original booking reference before retrying.
6. Open the appointment, confirm pending attendance, check in, start and complete. On another visit reschedule and reassign to a qualified practitioner. Cancel with the appropriate reason. Mark an eligible missed visit only after its grace period and after confirming the customer did not arrive.
7. Make an unexpected closure while future visits exist. Use Calendar to identify them, contact the synthetic customers, and resolve each appointment through its detail view. Reopen Calendar to confirm the new status or time. Keep a private reconciliation list until a dedicated impact queue is available.
8. Have both receptionists request the same slot and then different practitioners. Record the result and elapsed wait for both. After signing out, try returning to the private workspace. With the assigned-only account, verify access is restricted. Repeat the core flows at desktop, tablet and phone widths and with keyboard only.

## Migration and release coordination

The audit appendix enumerates all 54 prior rehearsal versions and 43 reported hosted versions, including the 16 shared IDs and the 27 hosted-only IDs. The 55th rehearsal version is `20261205031747_reserve_practice_configuration.sql`, a forward-adoption candidate. The 17 shared foundation files, 12 pinned Reserve files and Website canonical admission precede the 25 workspace candidates in `local/workspace/stages.mjs`. Preserve the Website admission predicate and registry. Reserve #59's standalone admission remains superseded. Local client registration, synthetic approval, test clocks, publication adapters and role fixtures stay outside production sources. Website owns the adoption ledger and must reconcile hosted-only and divergent versions before qualifying a forward migration.

The candidate adds an attendance flag with an existing-row default, an immutable configuration decision table, restricted executor privileges, three authenticated practice RPCs and a private channel-aware availability helper. Operator named creation and moves keep the existing transaction, generation fence and receipts. Guest intake and reception conversion keep their public selection contract. The populated test compares all pre-existing table columns and row hashes plus existing routine owners, ACLs and security modes before and after adoption.

Account owns verified identity, sessions, registered clients, consent, entitlement and revocation. Website owns shared schema adoption, environment client provisioning and any hosted recovery exercise. Performance and Arcana owners must check co-resident sessions and roles. Commercial eligibility, pilot approval and billing require their central owners. Closeout sections on restore evidence and rollback identify what prior exercises cover. The missing shared-platform proof is a timed restoration of compatible Auth, schema, tenant data and immutable receipts at an agreed recovery point. Proposed rehearsal objectives for the platform owner and practice manager to approve are at most one business hour of data loss and four hours to resume the private desk. Reuse an existing equivalent restore record if it demonstrates those measures.

## VVB requirements still open

The practice owner must confirm actual staff and assigned identities, locations/timezones, service durations and buffers, rooms, equipment, external diaries, scheduling cadence, leave/closure handling, no-show grace, required questions and approved wording, family/minor contact handling, attendance confirmation, consent channels, actual desk load, downtime fallback and recovery contacts. The platform owner must substantiate capacity, backup, restore, private transport, operating cost and monitoring. The synthetic optometry data cannot answer these questions. Guest verification delivery, public transport, publication qualification, manual assistive-technology review, the 5/20/50/100 No Preference benchmark and ten-way writes retain their independent gates.
