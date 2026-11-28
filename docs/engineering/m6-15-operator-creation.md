# Operator Appointment creation

Today, Calendar and the workspace navigation open the same New appointment journey. A user selects an existing tenant Customer, Service, Location, named practitioner and practitioner-local date, chooses an absolute available minute and confirms the reviewed offer. Successful creation returns the canonical reference. Detail navigation requires tenant-wide Appointment read access or a successful current own-scope detail read. Opening Today or Calendar makes a fresh authorized read. This implements the Appointment, Customer and operational workspace requirements in the [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit).

## Authority matrix

Every operation requires an approved Reserve OAuth client, live matching session and consent, ACTIVE tenant and membership, `tenant.read` and `appointments.create`. The database enforces these conditions inside both creation delegates. The Workspace context now projects the existing creation capability. Database invokers under public RPC names delegate to the existing NOLOGIN, NOBYPASSRLS booking executor.

| Role | Customer selection and reviewed named creation | Receipt recovery |
|---|---|---|
| Owner, Admin, Reception | Allowed with the standard role grants | Own exact request in the same tenant |
| Staff | Standard Staff role lacks creation authority | Denied |
| Custom | Requires the full selection permissions below for a new write | Current base authority and original actor, tenant, key and fingerprint |
| Create-only custom role with tenant.read | Cannot search or review a booking | Exact recovery only |
| Update-only, cancel-only or linked practitioner | Cannot create | Denied without base creation authority |

Customer lookup independently requires `customers.read_all`. Assigned-only customer access applies to an existing assigned Appointment. A new workflow needs `customers.read_all`, `services.read`, `staff.read` and either `availability.read_all` or `availability.manage_all`. There is no dedicated Location-read capability. Operational Location identity is projected only through the selected Service's enabled relationships under tenant and Service read authority. Settings management and arbitrary Location record access are separate. Appointment read and update capabilities are independent of creation.

## Selection, evidence and review

Customer lookup uses exact case-insensitive full name or email, exact phone or Customer UUID, a 2–160 character query and keyset pagination of ten results. Prefixes and wildcards have no special meaning. Operators explicitly select an ID. Results contain the profile name, stable customer reference and the last four telephone digits when present. Search input travels in a same-origin, subject-checked POST body. A Customer may come from an earlier genuine public booking without an Account. Empty matches explain that registration is pending. Each catalogue selector pages through at most 30 labels and IDs over currently eligible Staff–Service, Staff–Location and Service–Location combinations.

The accepted M4 named resolver requires an active online-bookable Service, active online-bookable and visible named Staff, an active Location and enabled M2 relationships. Staff-only delivery remains a product requirement beyond current resolver support. Public admission modes continue to govern the customer-facing path. A published, unarchived, required M5 form revision applicable to the Service and Location blocks operator creation, including a requirement introduced after review. The operator is the actor, the existing Customer is the sole primary participant, and the booking source is ADMIN. Customer consent, booking contact, questionnaire responses and external messages are never synthesized.

Version 47 extracts the v46 grid query so creation and reassignment use the same M3 minute predicate, recurrence/exception handling, DST decisions and stored buffered occupancy. Creation excludes no Appointment. The explicit review resolves the exact assignment. It displays the customer and assignment labels, applicable timezones, duration, buffers, booking grid, minimum notice and horizon. The accepted disclosure catalogue has no per-Appointment price permission, including for Owner. Commercial snapshots remain in PostgreSQL.

The offer contains its issue time and HMAC-SHA256 over the version, tenant, actor, customer ID and name, business timezone, exact M4 assignment composite and issue time. This binds labels, absolute start, price, currency, duration, buffers, grid, timezones, notice and horizon. Only the private booking executor can read the random signing key. Review does not allocate capacity. On confirmation the M4 transaction independently checks current selection permissions, required evidence, eligibility, working time, capacity and the live window, and compares the new assignment with the signed review. Offers are valid for 600 seconds inclusive. Exact recorded receipts remain recoverable after expiration.

## Transaction and recovery

The reviewed RPC fixes selection to NAMED. The historical public and private creation delegates can return matching original M4 receipts, including after another operator moves the visit. A miss returns `reviewed_creation_required`. The only writer is the restricted invoker containing the existing M4 fence, resolver, request claim, Appointment insert, initial history trigger, PRIMARY participant and pending outbox transaction. The reviewed fingerprint adds the exact offer. The request and recovery paths always return revision-one evidence. Private helpers accepting trusted inputs have no client EXECUTE grants.

Before POST, the workspace persists only the exact assignment IDs, start, signed offer and operation key in an origin-local journal keyed by authenticated subject, tenant and logical attempt. No profile or raw commercial values enter storage. An interrupted response retains the decision. Read-only lookup cannot create. A miss offers an explicit retry of the exact original request. The Worker retries serialization failures under the same key. A changed decision conflicts. Storage failure before journaling prevents submission.

## Rehearsal and adoption

Website owns the single forward candidate `20261128073416` after the accepted 46-version ledger and Website commit `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The signing key is generated per database at migration time. Preserve it with protected database backups. The populated upgrade compares records, receipt recovery, existing routine owners and definition deltas, ACLs, policies and memberships. Legacy creation regression fixtures run on v46. The new suites then exercise the v47 authority contract through genuine Auth/PostgREST, PostgreSQL, both booking transports and the authenticated workspace.

For rollback, close new submissions, retain the receipt-only interfaces and all versioned fingerprints, and allow outstanding reviewed decisions to reconcile. Coordinate a forward compensation with Website. Reinstalling the historical unrestricted M4 writer would remove the review boundary. Signed offers can expire without affecting durable receipts.

The next functional extension is authorized tenant Customer registration followed by booking, with duplicate-name disambiguation, minimal profile access and explicit on-behalf evidence collection. Existing customers remain independent from any optional future global identity or customer-controlled link. No Preference scalability, concurrent-write performance, connected capacity providers, manual assistive technology, hosted Account integration, guest abuse protection and canonical Website adoption remain independent release gates.
