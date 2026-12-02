# Operator-assisted booking evidence

M6.18 stacks on Reserve PR #74 at `ccffce60ddf2246d18f20d95c3f2ffa82a4f0191`. Website owns adoption of candidate `20261202090000_reserve_assisted_booking.sql` after the accepted 49-version ledger. The shared Account dependency is `6678951395e3fec86b5eaf8103df342cbd1ee57d`. Business Workspace sections 8 and 9 place booking answers on the Appointment and distinguish consent evidence from current communication preferences. [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## Authority

| Operation | Required authority |
| --- | --- |
| Select a subject and time | Live Reserve session and admission, active tenant membership, tenant.read, appointments.create, customers.read_all, services.read, staff.read and availability.read_all or availability.manage_all |
| Discover applicable wording | Selection authority plus booking_forms.read |
| Record customer-supplied answers | Discovery authority plus booking_answers.record |
| Record a policy response | Discovery authority plus booking_policies.record and an approved tenant, purpose and channel tuple |
| Commit | Revalidate the applicable requirements, caller, selection, current authority, offer and allocation in the serializable creation transaction |
| Read historical answers or sensitive policy evidence | This slice grants no historical read operation |

The three new permissions default to Owner, Admin and Reception. Staff and custom roles require explicit grants. Each tenant’s private assisted_capture_policy starts empty. A trusted administrator provisions a row only on the tenant’s express approval of that purpose and channel. Withdrawing the row withdraws that capture route. There is no client grant to write the approval registry.

## Response contract

The operator communicates each exact published revision and records the selected Customer’s own response by telephone or in person. The same Customer UUID identifies booker and primary participant. A booking-time email address or international telephone number is explicitly entered in the configured destination format. The current Customer profile is independent. A booking without applicable evidence continues through the ordinary reviewed flow.

| Purpose | Handling |
| --- | --- |
| Booking terms, cancellation policy, privacy notice, service acknowledgement, required consent | Separate wording, revision and explicit yes/no response for each approved purpose and channel. A required item needs an affirmative response. Optional items can be declined or left unanswered. |
| Marketing | Omitted from assisted capture. Communication preferences are unaffected. |
| Staff-only mandatory wording, missing channel approval, absent destination configuration, excessive applicable form size | A mandatory requirement blocks booking until a supported route exists. |
| Guardians, carers and other third-party respondents | Outside the self-response contract. |

The database selects up to 24 applicable items by tenant, service, location, publication and archive state. A required hidden item is checked before projection. Shared SQL validates the eight M5 question types, option identities and cardinality, dates, bounds, text lengths and required status. Each submitted response identifies the exact item and revision. The assisted input is a list so the database can detect repeated response keys. Historical M5 rehearsal installs the pure validation functions from the v50 source into its guarded disposable schema. Production functions resolve only private Reserve dependencies.

## Provenance and commitment

The existing people context carries the channel, responding Customer, destination and recording operator. A composite reference binds both recording identifiers to the same tenant and Appointment creation receipt. Each answer and policy response binds to that context’s channel and its immutable form revision. Existing public rows retain customer_booking provenance and null operator attribution. PostgreSQL supplies capture time. The existing immutability triggers continue to cover these records.

Form discovery returns a keyed version. The v3 proof binds that version, supplied responses, capture channel, destination, selected Customer, actor, tenant, named assignment, absolute start and v2 material-terms stamp. The operator sees the reviewed values. Only protected digests, opaque identifiers and the start enter the operation journal. The final envelope authenticates expiry reconciliation without re-entering personal data. The proof expires after ten minutes.

The historical creation RPC recovers v1 receipts. The v47 reviewed endpoint preserves v2 receipts and the mandatory-evidence guard. The assisted endpoint shares the M4 decision writer, fence, capacity allocation, history and outbox with those paths. Form publication, revision, settings and capture policy writers advance the same tenant fence. An error while writing people context, an answer or a policy response aborts the whole booking. Independently saved registration and profile corrections remain durable.

Receipt lookup is read-only and actor-scoped. A matching committed retry returns its original receipt. With no receipt, re-enter the original responses under the original key. Editing inputs under an uncertain key conflicts. If re-entry is impossible after expiry, explicitly closing the attempt checks the original proof and serializes against an in-flight commit. It returns an existing receipt or confirms permanent expiry before clearing the journal.

## Acceptance and handover

The populated rehearsal compares existing operational rows, public evidence, registration/correction history, old receipt recovery and authorization metadata. The assisted suite exercises real OAuth/PostgREST, rollback at three new write boundaries, competing requests and publication withdrawal. The workspace journey captures each viewport and verifies recovery across reload and account switching. The performance suite reports two warmups and 30 measured requests per scenario. The draft PR records commit-specific results.

### Windows loopback measurements

Each scenario used two warmups and 30 measured Auth/PostgREST requests. The public-competition fixture and browser rehearsal ran on a second disposable database during part of this sample. Values are milliseconds. Each scenario completed with zero timeouts and zero retries.

| Scenario | Median | p95 | Maximum |
| --- | ---: | ---: | ---: |
| Applicable form discovery | 873 | 1,930 | 1,966 |
| Validated evidence review | 2,170 | 3,112 | 3,499 |
| Evidence-bearing commit | 2,746 | 4,045 | 4,681 |
| Capacity conflict | 2,241 | 3,502 | 3,648 |
| Exact receipt lookup | 98 | 266 | 387 |
| No-evidence commit | 2,270 | 3,162 | 3,302 |

An earlier Windows benchmark run received an unclassified HTTP 503. A broad Windows browser rehearsal timed out waiting for an existing Start Service history row. The focused Edge journey subsequently passed all three viewport sizes, lost-request re-entry, lost-response recovery and subject switching. The draft PR links the complete GitHub workspace journey and its screenshots.

Canonical adoption, hosted Account integration, booking admission, abuse protection, commercial disclosure, global Customer identity, manager no-show settings, No Preference scalability, shared-resource and connected-location capacity, same-tenant contention, manual assistive technology and VVB release remain separate decisions. The Windows HTTP 503, correction latency variability and commitment performance remain open investigations. Recommended next bounded milestone is a tenant-authorized review and withdrawal workflow for assisted capture policy, with actor-attributed configuration history.
