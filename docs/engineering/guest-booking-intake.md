# M6.21 guest intake

M6.21 protects the disposable public booking writer and introduces a tenant-owned Booking Request. The forward migration follows the 52-version M6.20 integration ledger at `900a848738f89b509e5e666fc42a585fb0d55382`. Website owns reconciliation into the canonical ledger. The shared Account pin is `6678951395e3fec86b5eaf8103df342cbd1ee57d`.

## Identities and trust

A signed, time-limited guest cookie contains 256 random bits and is scoped to one publication. The server authenticates its scope and expiry on returning visits. PostgreSQL derives tenant identity from publication or a credentialed historical receipt. It stores keyed, tenant-specific signals for the guest and normalized email. A separate 256-bit recovery capability authenticates one operation. An exact retry also checks the protected fingerprint. A fresh identity can still hit the same contact or tenant limit. Name, email and verification never merge customer records. Only the self-booking path is supported. The submitted person is the primary participant. Email verification establishes access to a mailbox at verification time.

The loopback listener uses private no-store responses, HttpOnly SameSite cookies, same-origin POST, purpose-specific nonces, bounded bodies and limited sessions. The admission counters receive no forwarded client address. The existing local reader's immediate-peer limiter provides supplementary protection. A hosted transport needs an approved ingress, HTTPS, secure cookie configuration, provider, secret management and independent review.

## Verification and delivery

The isolated delivery login can request a challenge for a current published service and run bounded maintenance. Its callback receives a destination, code and purpose. The booking login cannot issue a code or read a challenge row. A successful challenge is single-use, lasts ten minutes and allows five incorrect guesses. The database protects the code with a keyed digest. A correct answer replaces that digest with the hash of a fresh secret. Consumption checks tenant, identity, normalized email, purpose and deadline inside the operational transaction. A rollback preserves the unconsumed proof. Repeat sends and throttled destinations have the same public response.

The acceptance harness injects an in-memory mailbox. Access to shared Supabase Auth email does not qualify a guest transactional sender. Default delivery is unavailable. A delivery failure directs the guest to contact the practice. No approved guest email or SMS provider, paid fallback or hosted release is part of this rehearsal. The local journey supports verified email. Telephone-only, third-party and guardian requests require practice assistance.

## Attempts and quotas

| Synthetic limit | Window and meaning |
| --- | --- |
| Guest | 10 admitted transport attempts in a rolling ten minutes |
| Tenant | 60 in a rolling minute |
| Global | 300 in a rolling minute |
| Contact sends | 3 per normalized tenant contact in a rolling hour |
| Open requests | 2 per guest and separately per contact, 50 per tenant |
| Future public Appointments | 3 per guest and separately per contact |
| New public operations | 100 per tenant per UTC calendar day |

A short database transaction admits an attempt and grants a random, hashed, payload-bound permit before protected work. Failed business operations leave that attempt recorded. Verification guesses commit on rejection. Global, tenant, guest and then send window rows are taken in that order. Each class uses a fixed two-byte slot space. Hash collisions conservatively share capacity. The global row serializes only the short admission phase. Unknown publications charge the global window. Credentialed historical operations retain their original tenant attribution.

The operational transaction uses serializable isolation, a per-operation advisory lock and the existing tenant booking gate. It rechecks mode, suspension, entitlement, publication revision, form, commercial terms and M4 assignment. Only a committed operation charges successful-operation quotas. Active requests count until their deadline or first terminal event. Future Appointments count after the database clock in SCHEDULED, CHECKED_IN and IN_PROGRESS states. Cancelled, completed, no-show and past starts fall outside that count. The daily total includes every new protected operation, including later withdrawals. Historical pre-v53 receipts retain their original recovery path. They have no verified guest/contact attribution.

Equivalent active submissions share a tenant-keyed digest of contact, normalized participant names, service and instant. A separate operation for the same submission receives a generic practice-contact result. Independently named household participants may use a shared contact within the same cap. The quota is a traffic control, never a Customer lookup.

## Request evidence and recovery

The migration creates six private RLS-enabled tables for the digest key, windows, challenges, operations, requests and request events. The NOLOGIN guest executor has narrowly scoped privileges. Ordinary API roles have no direct access. The existing public writer must provide a matching verified operation in the same transaction before a public principal or Appointment can be created. Operator writes keep their existing authority. The migration contains no dependency on the disposable `reserve_sample` schema.

The disposable dispatcher composes the private helpers with the existing commitment engine, publication adapter and M4 resolver. Named, fixed-term, self-booking requests store the requested location, practitioner, service, time, timezone, commercial terms, form revisions, exact supplied answers, explicit policy choices and assignment snapshot. The operation records actor, participant signals, publication and admission revisions, issue time and fingerprint. A PENDING event and its bounded recoverable projection commit with the evidence. An appointment, participation, appointment history, appointment-scoped evidence, capacity and outbox event arise only on the instant path. Instant named and No Preference booking continue through the existing writer.

The expiry is the earlier of submission plus 24 hours and requested start minus authoritative notice. Capacity checks compare the deadline directly. Maintenance and eligible receipt reads append EXPIRED at the original deadline. Withdrawal requires the original recovery credential, expected revision 1 and explicit POST confirmation. It appends WITHDRAWN once and leaves the original evidence intact. The enum reserves ACCEPTED and DECLINED. The current event constraint excludes both. Reception decisions and conversion require a later migration and a separate authorization review.

Recovery is bounded to the existing 24-hour capability lifetime. A status projection contains reference, state, revision and deadline. Publication withdrawal, admission changes and suspension can prevent new writes while an existing receipt remains retrievable. A reviewed, uncommitted submission is sealed with its independent recovery secret for at most ten minutes and is retired on authorized replacement or discard. Reconciliation after restart checks the receipt first. A retry of an uncommitted review repeats the authoritative decision.

## Privacy, rehearsals and rollback

Challenge expiry, used permits and review envelopes are checked on access. Bounded maintenance removes expired challenges, expired permits, expired reviews and idle attempt windows. Window retention is 24 hours. The proposed seven-day incident signals and 30-day aggregates have no collector in this implementation. Durable operational evidence is governed separately. No raw contact, recovery capability or code is needed in performance output.

The populated rehearsal creates a real synthetic pre-v53 booking, snapshots operational rows and database authority, applies the single forward migration, compares the snapshots, and recovers the historical receipt. The security suite exercises restricted logins, shared workers, process restart, exact replay, contact regeneration, admission changes and quota races. Faults injected at operation, request and initial-history insertion roll back the operational transaction. Browser acceptance covers a provisional request, withdrawal and an instant confirmation recovered after a lost response. The five-second workspace budget and existing retry bounds remain in force.

For an approved staging rehearsal, first materialize the exact shared ledger in a disposable environment. Apply the forward migration once, provision a reviewed private adapter and verify the four admission states and historical receipt recovery before enabling intake. On failure suspend new intake, preserve status access, and reconcile committed operations. Restore a disposable snapshot for a rehearsal rollback. Reverting just the listener leaves the new database guards in place and old public writers fail closed. Any hosted migration or corrective forward migration requires Website ownership and separate approval.

## Local measurements

Windows, two restricted workers, disposable PostgreSQL, synthetic users and two warmups followed by 30 measured operations per scenario. Each row includes all measured outcomes. Successful-operation quotas continued to accumulate across samples. Attempt windows were reset between cohorts for latency measurement and saturated independently.

| Operation | Success | Rejected | Median ms | p95 ms | Maximum ms | Retries | Timeouts |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| attempt admission | 30 | 0 | 3 | 20 | 21 | 0 | 0 |
| verification issuance | 30 | 0 | 5 | 13 | 16 | 0 | 0 |
| verification checking | 30 | 0 | 7 | 25 | 32 | 0 | 0 |
| request review | 30 | 0 | 9 | 19 | 33 | 0 | 0 |
| request commitment | 30 | 0 | 28 | 56 | 110 | 0 | 0 |
| request receipt | 30 | 0 | 7 | 24 | 34 | 0 | 0 |
| semantic duplicate | 0 | 30 | 10 | 30 | 50 | 0 | 0 |
| pending quota conflict | 0 | 30 | 11 | 33 | 57 | 0 | 0 |
| request withdrawal | 30 | 0 | 7 | 13 | 13 | 0 | 0 |
| protected instant booking | 30 | 0 | 145 | 233 | 260 | 0 | 0 |
| operator booking | 30 | 0 | 2322 | 3460 | 3719 | 0 | 0 |

A 50 ms monitor observed zero lock-wait samples during this latency cohort. Sampling can miss short waits. A separate race observed the protected writer waiting behind an authenticated admission change before rejecting the stale request. Across two worker pools at concurrency four, 60 tenant and 300 global admissions succeeded and the next attempt in each scope was rejected. An earlier 60-way simultaneous attempt exceeded the disposable login's four-connection limit (PostgreSQL 53300). That rejection preceded database admission. Increasing the connection cap was outside this rehearsal. These measurements cover synthetic inputs and are insufficient to size a hosted pool.

The Edge screenshots cover [desktop verification](evidence/m6-21/desktop-verify.png), [pending request](evidence/m6-21/desktop-pending.png), [mobile verification](evidence/m6-21/mobile-verify.png) and [recovered Appointment](evidence/m6-21/mobile-booked.png).

## M6.22 handover and remaining release decisions

Reception will need tenant-authorized request listing and detail, minimal evidence disclosure, an explicit expected-revision decision, and fresh availability, admission, entitlement and capacity checks under the booking fence. Conversion will need atomic Appointment creation, original request/evidence linkage and exactly-once terminal history. Acceptance or withdrawal racing for the same request must have a single winner. No pending request reserves the proposed time.

Outstanding release investigations include the Windows booking HTTP 503, Start Service timeout, Appointment-detail connection refusal, confirmation authorization redirect and staff-preparation HTTP 401. Contact-correction variability, commitment latency beyond the workspace budget, same-tenant contention and No Preference scalability remain open. Connected Location and shared-resource capacity, commercial disclosure, manager no-show configuration, manual accessibility, hosted Account integration, real delivery qualification, approved retention and Website adoption remain separate release decisions.
