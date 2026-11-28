# Tenant-private Customer contact management

Customers opens from the active business workspace independently of Appointment creation. An authorized operator searches within the business, selects a Customer UUID, sees the current profile and can review email and telephone corrections. An independently authorized booker can continue with that Customer in the existing M6.15 journey. The accepted [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit) treats contact values as matching signals and distinguishes current profiles from booking-time evidence.

## Authority

Every RPC checks the approved Reserve OAuth client, live session, consent, active business, active membership and `tenant.read`. Search and detail require `customers.read_all`. Review, correction and receipt recovery also require `customers.update`. The Worker verifies subject and origin, uses POST bodies for personal information and responds with private, no-store data.

| Role | Tenant-wide discovery and contact detail | Correct and recover |
|---|---|---|
| Owner, Admin, Reception | Yes under standard grants | Yes under standard grants |
| Staff under standard grants | Assigned Appointment context only | Denied |
| Custom tenant-wide reader | Yes | Requires separate update capability |
| Custom update-only or assigned-only reader | Denied | Denied |
| Custom tenant-wide reader and editor | Yes | Yes, independent of Customer registration and Appointment creation |

Search uses an exact case-insensitive full name, email, formatted international phone or Customer UUID. Input spans 2–254 characters. Pages contain at most ten Customer references, names and optional telephone suffixes ordered by UUID. The operator explicitly chooses among people sharing names or family contacts. Unknown, foreign and profile-less IDs receive the same unavailable-profile result.

## Correction contract

Website owns forward candidate `20261128113500` after integrated version 48 and canonical Account commit `6678951395e3fec86b5eaf8103df342cbd1ee57d`. One positive integer column starts each existing and new profile at revision 1. Migration creates no historical events. The other new relation is a private append-only correction receipt. A dedicated NOLOGIN/NOBYPASSRLS role has column-level UPDATE on email, telephone and revision and cannot change names, Customer UUIDs or tenant ownership. Its private helpers and existing signing key have no ordinary API-role access. The public invoker RPCs delegate to protected functions with fixed search paths.

| RPC | Result |
|---|---|
| `reserve_search_customer_profiles` | Bounded tenant-only identification choices |
| `reserve_customer_profile` | Reference, name, current contacts and revision |
| `reserve_review_contacts` | Current profile, normalized proposed contact pair and protected review |
| `reserve_correct_contacts` | Original receipt or one atomic revision advance and evidence record |
| `reserve_contact_receipt` | Exact receipt, or a read-only miss indicating whether the reviewed revision is obsolete |

Both contact fields must be present. JSON null explicitly removes a value. Omitted fields, extra fields, blank strings, malformed contacts and unchanged normalized pairs are rejected. The M6.16 PostgreSQL validator handles canonical email and international phone normalization. Contact-free profiles and shared contacts are valid. The workspace uses explicit removal controls and displays both sides before confirmation.

The HMAC binds a contact-correction domain, tenant, actual actor, Customer UUID, expected revision, operation UUID and both normalized contact values. The write serializes requests sharing the actor/tenant/key and locks the reviewed profile. PostgreSQL checks the current authority, fingerprint and revision, updates only contact fields and revision, and appends one receipt in the same transaction. An accepted retry returns its original receipt even if a subsequent correction committed. The receipt records actor, membership, database time, resulting revision, Customer, changed-field indicators and protected proof. It holds no prior or proposed raw contact values.

## Recovery and evidence

The browser stores only Customer UUID, expected revision, operation key and proof under the original subject and tenant. Checking the receipt never writes. A current-revision miss permits explicit re-entry and re-review of the exact normalized values. A miss observed after a revision advance retires the obsolete decision. A confirmed receipt identifies the original resulting revision, and a separate fresh read supplies the current profile.

The new adapter distinguishes database cancellation, serialization exhaustion, dependency failure and uncertain transport without reflecting raw database diagnostics. The earlier Windows booking HTTP 503 remains unclassified. Correction does not change the historical booking adapter or its timeout policy.

Operator and public registration both keep the same profile model. Public principal attribution, booking-time contact destination and participant names, form answers, consent, outbox, history and receipts stay with the original booking. Current contact changes establish neither verification nor consent. A v47 booking offer remains valid across contact-only corrections when all independently bound terms, authority and evidence requirements still hold. Future communication delivery needs a reviewed policy for choosing a destination.

## Adoption and next slice

Rehearse the single Website-owned v49 migration against populated v48, verify the exact grant and data delta, and retain the receipt reader if new corrections must be closed. Preserve committed profiles, revisions and evidence during a forward compensation. Independent engineering/security review precedes canonical adoption.

The next bounded operational slice should collect explicit on-behalf booking answers and consent evidence with actor, participant, source and wording revision. Booking admission modes, guest abuse protection, global identity, no-show grace configuration, commercial disclosure, connected capacity, No Preference, contention, manual accessibility and hosted Account review retain their separate gates.
