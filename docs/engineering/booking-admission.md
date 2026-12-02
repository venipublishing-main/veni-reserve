# Public booking admission

M6.20 adds a public admission decision per business and optional Service override. The local M5 transport demonstrates the contract. Public Booking Request intake and reception approval await M6.21 and M6.22 respectively.

## Effective policy

| Tenant configuration | Service override | Effective public action |
| --- | --- | --- |
| Absent | None | STAFF_ONLY at revision 0. Contact the practice. |
| Suspended | Any, including INSTANT | Suspend every new public submission. |
| Provisioned, enabled | INSTANT | May commit the exact reviewed Appointment when all other checks pass. |
| Provisioned, enabled | APPROVAL_REQUIRED | Explain that approval is required and request intake is unavailable. |
| Provisioned, enabled | STAFF_ONLY | Direct the guest to the practice. |
| Provisioned, enabled | None or explicitly removed | Apply the business default, with the corresponding action above. |

Provision the default first. STAFF_ONLY is the recommended initial value. A manager can explicitly provision STAFF_ONLY at revision zero. Subsequent unchanged proposals are rejected. Restoring submissions resumes the configured modes at a new revision. Admission affects public commitments. Existing public discovery, online_bookable, Account entitlement, publication generation, Service lifecycle, assignment, commercial terms, evidence and capacity checks retain their own meaning. Operator creation for a non-public Service remains a separate eligibility question. Practice approval of a future request and attendance confirmation of an existing Appointment are different decisions.

## Authority and delivery boundary

Website owns the canonical migration ledger. Reconcile the sole candidate `20261202150858_reserve_booking_admission.sql` after v51 on the accepted Website foundation `6678951395e3fec86b5eaf8103df342cbd1ee57d`. Reserve standalone and prior staged ledgers remain usable. No tenant receives a grant of INSTANT on upgrade. The disposable fixture explicitly provisions its synthetic businesses. The migration has no dependency on the fixture schema.

The append-only admission table is the source of current state, actor history and durable configuration receipts. Its tenant/revision key orders changes. A partial tenant/Service index locates the latest override. One tenant-wide generation deliberately invalidates all outstanding offers on any change, including withdrawal followed by restoration. The configuration call returns at most 20 Services per page and the last 20 decisions. The reviewed command binds the exact proposal, tenant, actor, expected revision and operation key. Both management routines require the approved Reserve client, current session and consent, an active tenant and membership, tenant.read and tenant.settings_manage. Current authority is checked again on receipt lookup. Two NOLOGIN, NOBYPASSRLS roles separate resolution and configuration. Only the private trigger path uses the restricted current-transaction principal projection.

The Settings client persists the confirmed command under subject, tenant and operation key before sending. A verified receipt clears it. An uncertain response offers read-only lookup and exact retry. A stale revision requires a new review. Configuration history records both operator and membership. The shared workspace session and same-origin checks apply to the new routes.

The M5 catalogue, proposal, ticket signer and restricted writer in `local/published-catalogue` are disposable. Only the canonical admission resolver, history, configuration interfaces, principal/Appointment triggers and allocation fence belong to the migration. The fixture passes the reviewed generation inside the public ticket's MAC. Canonical triggers check Service, current generation, mode and transaction-scoped principal before allocation. A change advances the existing booking fence. Conflicting serializable transactions retry against the committed winner. The existing Appointment transaction writes the Customer, principal, participant, evidence and receipt atomically. Recovery reads the original authenticated receipt before any new decision. A withdrawal or later policy change cannot revoke the fact of a committed transaction. Existing principal records retain their original contents and receive nullable review metadata.

Coordinate any separately approved rollout with Website. Stage the ledger, validate default denial and exact historical receipt recovery, replace the fixture transport only in the disposable environment, then explicitly provision synthetic policies through a manager. To contain an incident, suspend new guest submissions and preserve receipt access. Retire any incompatible writer and use a reviewed forward correction while retaining admissions and Appointment history. Production public routing remains disabled.

## M6.21 and M6.22 design

Give each Booking Request a tenant-bound UUID and an opaque random guest recovery capability, stored as a hash with an expiry. A tenant-local guest principal identifies the original submitter. Bind a separate idempotency key and canonical fingerprint to that principal. Record the intended customer and participant relation, verified contact proof, exact named assignment or reviewed assignment rules, timezone and instant, Service, Location, duration, buffers, price and currency, form revisions, affirmative purpose-specific evidence, publication generation and reviewed admission revision. Record the original evidence immutably with bounded access. A PENDING request has a revision and an expiry but occupies no Appointment capacity.

Propose expiry at the earlier of 24 hours or the latest permissible acceptance instant before the requested start. Persist one transition out of PENDING to ACCEPTED, DECLINED, WITHDRAWN or EXPIRED under expected revision and an exact operation key. The guest recovery capability permits a bounded receipt read or explicit withdrawal. Expiry must be enforced at read and mutation time even when cleanup is delayed. Decline records a bounded reason category. Do not reveal private operator notes to the guest.

At reception acceptance, verify current approved operator session, membership and explicit request-acceptance and booking authority. Under the existing transaction fence, revalidate the pending revision, current approval-required mode and suspension, entitlement and publication, customer/participant binding, form evidence and all reviewed material terms. Revalidate eligible assignment, working hours and capacity at the exact proposed instant. Only the transaction that creates the Appointment may mark the request accepted. Record the originating guest principal, approving operator and membership, Appointment ID, event and exact receipt in that transaction. A stale slot or changed requirements leave no Appointment. Allow explicit decline, expiry or a new time-limited counterproposal. Changed terms, time or assignment outside the original consent require fresh affirmative customer review and evidence before acceptance.

## Guest abuse protection before any public intake

Threats include repeated distinct valid submissions, distributed queue flooding, repeated verification sends, replay after a restart, and starvation of a shared household or tenant. Existing HTTP connection limits protect concurrent sockets only. Start with existing PostgreSQL and approved transport capacity. Treat the following limits as provisional rehearsal settings.

1. Derive the tenant from the verified publication. Issue random, signed, tenant-bound guest sessions and single-use submission challenges. Validate origin, expiry, form fingerprint and current decision. Accept network metadata only from the configured trusted ingress. Store a truncated, keyed rotating network signal. Browser-supplied identities or arbitrary forwarding headers confer no quota or attribution.
2. Bound body size and verification attempts before expensive form/availability work. Start with 10 attempts per guest per 10 minutes, 60 per tenant per minute and 300 globally per minute. Use short PostgreSQL counters and fixed lock order across global, tenant, principal and contact buckets. Use bounded waits, shed excess traffic and return a uniform retry window. All workers consult durable shared state. Restarting or distributing a worker cannot reset the budget.
3. Verify contact possession with a short-lived single-use link or code through an already-approved zero-incremental-cost channel. Bind challenges to tenant, contact, guest and purpose. Limit sends to 3 per contact per hour and 5 guesses per challenge. Use non-enumerating responses. When delivery is unavailable or the zero-cost allowance is exhausted, close intake and provide the practice contact route. Offer an accessible step-up or operator-assisted alternative for suspicious traffic. No paid fallback.
4. In the same transaction as intake or instant booking, first authenticate the exact prior receipt and compare its fingerprint. An exact retry consumes a bounded read allowance but no second successful-operation quota. A different payload with the same key conflicts. Check semantic duplicates using the tenant, verified contact, participant, Service and requested time. Limit a guest initially to 2 pending requests and 3 future public Appointments; limit tenant pending volume to 50 and 100 new operations per day. Enforce aggregate limits across principals sharing a verified contact, with human review on legitimate family bookings. Shared addresses or devices alone do not establish customer identity. Track counts through decline, expiry, withdrawal and Appointment lifecycle. Apply limits to both instant and approval paths.
5. Store keyed tenant-scoped contact and network digests separately from operational evidence. Limit access to abuse operators, redact logs and return generic denials. Propose 24-hour attempt buckets, 7-day pseudonymous incident signals and 30-day aggregated counts. Independently retain necessary booking and consent evidence under the approved record policy. Exercise cleanup, key rotation, shared-household recovery and suspension before opening intake. Rehearse concurrent limits across independent workers, downtime, replays, unavailable verification and tenant/global saturation at R0.

Retain separate release gates for Windows HTTP 503, Start Service timeout, contact-correction variability, commitment latency, No Preference scalability, same-tenant write contention, connected capacity, commercial disclosure, manager no-show configuration, manual accessibility and hosted Account integration. See [public commitment](public-booking-commitment.md) for the existing allocation and disclosure contract.

## Windows verification

Two disposable projects exercised a clean 52-version installation and a populated v51 upgrade. The populated rehearsal fingerprinted existing relations, compared routine definitions, owners, privileges, policies and role memberships, redeemed a pre-upgrade public receipt and rejected a pre-upgrade uncommitted ticket. Independent PostgreSQL connections observed the existing fence in both orders. The suite checked the public proposal over HTTP and used the restricted transport to test commitment and recovery. It also created ordinary and evidence-bearing operator Appointments during public suspension.

The following Windows loopback measurements are milliseconds. Each scenario discarded two warmups and completed 30 measured operations with zero retries and timeouts. The policy and operator calls used real Auth/PostgREST. The public writer used its restricted database role.

| Scenario | Median | p95 | Maximum |
| --- | ---: | ---: | ---: |
| Configuration read | 742 | 1,567 | 1,796 |
| Manager review | 39 | 70 | 113 |
| Policy commitment | 112 | 246 | 251 |
| Conflict | 40 | 81 | 91 |
| Receipt lookup | 63 | 126 | 200 |
| Public booking | 75 | 102 | 113 |
| Operator booking during suspension | 2,115 | 2,844 | 3,103 |

A separate Windows run recorded a 5,972 ms operator commitment p95 and 6,224 ms maximum. These are direct database API observations and exceed the five-second workspace budget. Keep the commitment-latency release gate open.

A focused Microsoft Edge journey used real OAuth sessions, the Worker and PostgreSQL. The test-only loopback proxy withheld one command before forwarding and one successful reply after PostgreSQL committed. The real workspace transport reached its 5,000 ms deadline on each. The first attempt left the Appointment count unchanged. Receipt lookup, exact retry and recovery after switching accounts retained the same key and produced one Appointment. The production timeout is unchanged. The full historical workspace journey runs separately in CI. An earlier local full-workspace pass lost its development-server connection during Appointment detail; the focused evidence does not classify that interruption.

The Settings journey covered discard, confirmed change, lost-response recovery after a subject switch, Service override, inheritance, suspension, restoration and attributed history. [Desktop](evidence/m6-20/booking-admission-desktop.png) | [Tablet](evidence/m6-20/booking-admission-tablet.png) | [Mobile](evidence/m6-20/booking-admission-mobile.png).
