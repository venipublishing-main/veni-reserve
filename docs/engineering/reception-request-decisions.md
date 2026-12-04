# Reception approval and decline

M6.22 extends M6.21 at `0fa9daa29f8c7821468af3f708f9c9ed6fa571a2`. Website owns the proposed 54th ledger entry, `20261204135308_reserve_reception_decisions.sql`, after guest intake. The accepted Website foundation remains `6678951395e3fec86b5eaf8103df342cbd1ee57d`.

## Reception authority

Every call requires approved Reserve OAuth admission, a current Account session and consent, active membership in the active target business, and `tenant.read`. Permissions apply independently in the existing Reserve role catalogue.

| Operation | Additional permissions |
| --- | --- |
| List | `requests.list` |
| View original responses and participant | `requests.read` |
| View the verified mailbox on detail | `requests.read`, `customers.read_all` |
| Review, accept, recover acceptance | `requests.read`, `requests.accept`, `appointments.create`, `customers.read_all`, `services.read`, `staff.read`, and either `availability.read_all` or `availability.manage_all` |
| Review, decline, recover decline | `requests.read`, `requests.decline` |
| Navigate to the resulting appointment | `appointments.read_all` on the detail projection, then independent Appointment detail authorization |

Owner, Admin and Reception receive the four request permissions. Staff and custom roles depend on explicit grants. The new private executor cannot log in or bypass RLS. Public API roles have no direct access to the decision journal.

## Queue, decision and recovery

The workspace opens in Pending. A user with detail permission alone can open a known request reference. Each state has a separate descending `(submitted,id)` keyset cursor and pages of 25. Rows contain the request reference, participant's given name, requested slot in its Location timezone, Service, Location, practitioner, submission, expiry and revision. The detail adds the original assignment, respondent, material terms, exact versioned answers and policy responses. Verification establishes possession of the submitted mailbox.

The review proof binds tenant, user, membership, request, original evidence fingerprint, revision, operation key, decision and decline category. The serializable commit repeats authorization, reads the allocation fence and locks the request. Acceptance resolves the original named selection against the existing M4 scheduling and capacity engine. A changed form, commercial term, admission revision or unavailable slot leaves the request pending until it expires or a separate terminal decision commits. Decline requires a reviewed category. The database clock determines expiry, including at deferred validation.

A conversion creates the Appointment under its original public principal. The first action is ADMIN with the authenticated approving user. The immutable decision identifies the actual membership and joins the terminal event, Appointment and original verified guest operation. Appointment answers and policy responses retain the public customer channel and original intake timestamp. The tenant-private resolver creates a separate unverified Customer. Matching email alone cannot link a previous Customer. The original guest operation and fingerprints remain immutable. Quotas resolve its effective Appointment via the decision link and count the original operation once. Only the canonical Appointment occupies capacity.

The workspace saves the operation key, opaque proof, request ID, decision and expected revision under a subject-and-tenant key before sending. After a timeout it can look up the exact decision or retry with the same envelope. A negative lookup alone keeps the envelope for retry. Guest status uses the original recovery capability and intake recovery window. An accepted guest receipt includes the public booking reference. Customer actions on a terminal request cannot cancel an Appointment.

## Website adoption and local verification

The production migration's private `request_public_context` denies by default. Website adoption must connect a current publication decision, authoritative Account entitlement, the requested generation and the public form and terms, under the same tenant fence used for publication withdrawal. The local fixture in `local/workspace/request-publication.sql` installs this contract only in the guarded disposable project. Keeping this adapter unavailable blocks approval and permits authorized decline. No sample schema appears in the migration.

The populated rehearsal seeds protected instant booking plus pending, withdrawn and expired requests at v53, then checks preserved evidence and authority deltas at v54. The clean rehearsal replays all 54 versions. The exact function, owner, execute, table, column, schema, policy and membership deltas are recorded in `local/workspace/request-upgrade-inventory.json`. The populated job checks this inventory and recovers the original v52 and v53 receipts. Local tests exercise the real restricted guest transport, Auth/PostgREST sessions, write-boundary rollback and concurrent transactions. Competing transactions are observed through `pg_blocking_pids`. After a converted Appointment is cancelled or completed, its contact can use the released future-booking allowance. Check-in and starting service retain that allowance. Browser acceptance runs the OAuth Worker and uses a loopback upstream to delay a genuine commit or withhold it before dispatch. Evidence comes from the run that exercised each path. The decision latency suite paces synthetic requests against the installed abuse windows.

## Local acceptance evidence

The Windows rehearsal observed ten blocking relationships and seven serialization retries across competing writers. Requests for identical capacity and the last verified-contact allowance each produced one winning Appointment. Cancellation released the allowance for the original instant-booking retry. A second converted Appointment retained its allowance through check-in and start, then released it on completion. A decision that reached its exact expiry before commit rolled back. The pre-upgrade public receipt and original submission fingerprints survived adoption.

Edge exercised the actual OAuth Worker on three viewport sizes. A desktop approval and a tablet decline committed before their responses timed out. Reload recovered each decision. The mobile timeout occurred before dispatch, and retrying the original signed operation committed once. The resulting Appointment opened from the receipt, appeared on its dated Calendar, and Today fetched a fresh authorized agenda. The CI artifact contains all nine queue, review and receipt captures.

[Desktop queue](evidence/m6-22/desktop-queue.png) · [Tablet decline review](evidence/m6-22/tablet-decision.png) · [Mobile recovered approval](evidence/m6-22/mobile-receipt.png)

## Outstanding release gates

Independent M6.22 engineering and security acceptance remains required. Website canonical adoption, hosted Account integration, real verification delivery, hosted ingress and secure sessions, retention and abuse policy, commercial disclosure, manager no-show configuration and manual accessibility remain open. Performance gates include the five-second commitment budget, same-tenant contention, No Preference scalability and connected Location/shared-resource capacity.

The earlier unclassified Windows booking HTTP 503, Start Service timeout, Appointment-detail connection refusal, confirmation authorization redirect, staff-preparation HTTP 401 and contact-correction latency variability remain open. Customer counterproposals, pilot activation and public publication require separate decisions.
