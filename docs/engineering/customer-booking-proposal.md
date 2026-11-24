# Customer booking proposal · M5.3

The synthetic Alder Clay Studio journey ends at provisional review. A valid date and time links to Customer details, then applicable Questions and policies, and finally a review with edit and discard controls. The page shows the Location timezone, public Service terms and named Staff or No Preference. The final commitment control is disabled.

## People and identity

The M4 Customer UUID belongs to exactly one Tenant. The existing M4 Participant still identifies the single primary attendee for an Appointment. Optional customer_profiles rows add names and contact signals. A legacy Customer needs no backfill. No Account, membership or Staff identity participates in this resolution.

| Input | Rule |
| --- | --- |
| Booker given name and surname | Both required, trimmed, NFC, up to 80 characters each |
| Booking destination | Exactly one Tenant-configured field. Email is trimmed and lowercased, maximum 254 characters. Telephone accepts spaces, parentheses and hyphens and normalizes to an international plus and 7–15 digits. Neither field verifies identity. |
| Primary participant | Self by default. When the Tenant enables the synthetic on-behalf flow, collect the separate participant’s given name and surname and an explicit relationship claim. The booker supplies the contact destination. |
| Other personal data | Birth date, identity, home address, clinical information, account linking and permanent dependant relationships are outside this contract. |

The private invoker function `reserve_internal.new_unverified_customer(uuid,text,text,text,text)` always allocates a new Tenant-owned UUID and profile in the caller’s transaction. It performs no lookup. Two identical names and shared family contact details can produce distinct Customers even within one Tenant. It has no client EXECUTE grant. Future verified reuse and privileged duplicate review need a separate identity decision.

The future booking_people_context row references the canonical primary Participant through a Tenant-composite foreign key. It also binds a Tenant-owned booker, booking-time names, contact channel, destination and relationship claim. Self-booking uses one identity in both roles. A guardian/carer claim establishes neither legal authority nor access to a participant’s other information. Operational on-behalf commitment requires an approved purpose-specific authority policy and remains unsupported.

## Questions, policies and immutable evidence

The additive Website migration candidate is `20261124081849_reserve_customer_booking_evidence.sql`. It creates seven private tables, an exact Participant composite key and the internal resolver. Website must reconcile this once in its forward ledger. The migration contains no sample roles, grants, publication decisions or content. All seven tables enable RLS and revoke client privileges. Definition revisions, booking context, answers and consent evidence reject updates, deletes and truncation.

- booking_form_settings selects contact requirements and enables the on-behalf preview per Tenant.
- booking_form_items owns stable question/policy identities, audience, archive state and an explicit published revision. booking_form_revisions binds exact wording, purpose/type, required flag, option IDs and labels, validation rules, and optional Service and Location scope. Cross-Tenant references fail.
- booking_answers and booking_consent_evidence bind one exact immutable revision per item and Appointment, its immutable people context, channel and capture time. Reading the referenced revision reconstructs the original wording, schema and choice labels after republication. Evidence is private. Current delivery preferences, withdrawal and later preference changes require a separate model.
- Booking terms, cancellation/rescheduling, privacy notice, service acknowledgement, required consent and optional marketing have distinct purposes. The privacy notice records acknowledgement. The Tenant owns lawful purpose and wording. No answer or marketing permission becomes a profile field.

The form allows up to 24 applicable items and 12 options per choice. Unknown kinds or unsupported rule shapes deny the form. Required yes/no accepts either answer. Required acknowledgement needs an explicit positive choice. Optional policy refusal and omission are distinct. Text is bounded to 160 or 1,200 characters, with narrower configured limits. Number and real calendar date support inclusive minimum and maximum, dates from 2000 through 2100. Multiple choice uses distinct stable option IDs and supports a maximum count. Conditional questions are deferred.

## Draft lifecycle and authority

The loopback listener owns each draft in process memory. Only the selected public context travels in the initial link. Personal fields use a size-limited POST and a 303 redirect to a clean URL. Native forms have autocomplete disabled. Responses use no-store, no-referrer, noindex and the existing restrictive CSP. No draft field enters a database query, diagnostic, cookie, telemetry stream, outbox or browser storage.

| Boundary | Enforcement |
| --- | --- |
| Session | Random 256-bit ID plus independent rotating 256-bit form nonce. HttpOnly, SameSite=Strict, scoped path. The server binds slug and publication generation and accepts one operation per draft at a time. |
| Lifetime and size | Absolute ten-minute TTL, one-second sweep, discard on abandonment or loss of authority, 128 sessions per process. One 16 KiB URL-encoded request, one validated details object and one bounded set of answers per session. No cumulative append or arbitrary draft keys. |
| Request admission | Exact loopback Host, 512-character URL ceiling, two concurrent admitted reads, global and peer/business quotas from M5.2. POST requires same-origin plus a form nonce. Native Edge may send an opaque Origin with no-referrer. That case additionally requires same-origin Fetch Metadata and a document navigation. |
| Form authority | A fixed private transport reads published, nonarchived, customer-visible revisions for the selected Tenant, Service and Location. Its function calls the existing publication/Account decision. The transport has no Customer, answer, consent or Appointment writing rights. Every progression reads the selected day, applicable form and a fresh catalogue decision. |
| Recovery | A disappeared start returns to refreshed availability with the upstream choices. A new time for the same generation can reuse valid details. A digest of the complete applicable form detects changes. Only exact applicable item/revision keys survive. Changes to people clear earlier answers and choices. A later review reads authority again. |

Local HTTP cookies are suitable only for the disposable loopback demonstration. Hosted adoption needs dedicated HTTPS origin, Secure cookies, ingress request/log redaction, protection against caches and session leakage, an approved retention policy, bounded shared session handling or affinity, an operational privacy review, and an authoritative Website publication/Account adapter. Browser controls cannot prevent a user from copying or taking a screenshot of a displayed form.

## Verification and reproduction

Use the frozen repository toolchain and the pinned Website ledger described in the M4 rehearsal. Follow the practitioner-schedules CI job from an empty disposable project, including its populated M4 upgrade. The published-catalogue acceptance step now rehearses the M5.3 migration after M5.2 has populated a live synthetic publication. It compares ordered whole-row digests and counts across every existing Reserve, internal, publication and auth.users relation. Private domain proofs use privileged synthetic inserts inside a rolled-back transaction. Separately, the anonymous journey compares the database at entry, details, questions, consent, review, refresh, edit, discard and expiry. All inventoried rows match the baseline. Holds have no table or writer in this stack.

Run `node local/published-catalogue/acceptance.mjs <disposable-stack> --edge` in that same fresh rehearsal to include actual Edge acceptance. Install Playwright Core 1.56.1 under `.tmp/edge` and use the local Edge channel. Screenshots appear under `.tmp/edge-evidence/{desktop,mobile}-proposal-{details,questions,review,revised,recovered}.png`. The application suite includes 28 additional form cases. Eleven real HTTP groups and the private SQL proof cover the proposal flow. Edge checks both 1280×860 and 390×844, keyboard focus, explicit choices, edits, stale policy and a real operator taking the selected time. All fixtures use fictional people. Captured review screens are available for [desktop](evidence/m5-3/desktop-proposal-review.png) and [mobile](evidence/m5-3/mobile-proposal-review.png).

Separate local read measurement, 30 warmed samples with five applicable items, measured 3.7 ms median and 5.7 ms p95 on the development machine. Full No Preference projection remains blocked at about 3.8 s p95 at 20 Staff, 10/14 timeouts at 50 and 14/14 at 100. Same-Tenant independent writes at concurrency ten previously committed 12/40 and exhausted retries for 28/40. A small form read does not resolve either workload.

## M5.4 commitment handover

1. Approve a public-channel principal and actor attribution compatible with M4 history and receipts. Unaudited guest-to-ADMIN or guest-to-Membership mapping is prohibited. Approve operational on-behalf authority separately.
2. Accept an opaque, scoped submission with a high-entropy idempotency key. Scope receipts by Tenant, public channel and verified submission principal/session. Bind a canonical request digest. Same-key replay must return the same safe result and changed payload must conflict.
3. Inside the authoritative transaction re-resolve slug, active Tenant, exact generation, organisation-bound Account grant, Service, Location, named Staff or No Preference, Location-local date, absolute start, exact published question and policy revisions. Revalidate all answers, explicit acknowledgements, optional marketing choice, booker, participant and communication destination. Reject a changed requirement and return the customer to review.
4. Resolve Customers privately only after validation. Self-booking resolves one Customer. A separately authorised on-behalf transaction resolves two without linking histories. Check current assignment and capacity using the accepted transaction and locking semantics, including required sources, buffers and competing bookings.
5. Persist Customer/profile, Appointment, primary Participant, immutable people context, validated Answers, exact policy evidence with actor/channel/time, history, receipt and minimal outbox atomically. A failure rolls back the complete transaction. Keep personal answers, names and contact destinations out of ordinary outbox or logging payloads. Stale capacity returns to time selection with valid draft input.
6. Return only a customer-safe outcome for that submission. Keep internal IDs, matching signals, hidden assignments, other Customers and private history inaccessible. Approve production actor model, admission, safe retry, monitoring and both unresolved load gates before any live use.

Local engineering review may proceed. Hosted publication, public commitment, VVB registration, live communications and billing remain separately gated.
