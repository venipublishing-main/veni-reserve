# Tenant-private Customer registration

Version 48 follows the accepted 47-version ledger and Website Account baseline `6678951395e3fec86b5eaf8103df342cbd1ee57d`. Website owns the forward migration candidate `20261128104000_reserve_customer_registration.sql`. It adds a restricted database role, one private registration receipt table and three authenticated RPCs. The existing M5 Customer and profile remain authoritative. [Master Product Ledger, Customer matching and VR-141](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## Authority

PostgreSQL checks the approved Reserve client, live session and consent, active tenant and membership, `tenant.read` and `customers.create` on review, commit and recovery. Possible matches require `customers.read_all`. Assigned-only access covers the existing assigned Appointment context. Each receipt belongs to the originating tenant and operator. The Worker checks the current subject and same origin and sends private, no-store responses.

| Existing role | Registration | Duplicate review | Continue to booking |
|---|---|---|---|
| Owner, Admin, Reception | Yes | Yes | Yes with current M6.15 permissions |
| Staff | Denied under standard grants | Denied in this flow | Denied under standard grants |
| Custom registrar with tenant read | Yes | Only with tenant-wide Customer read | Only with separate Appointment and selection permissions |
| Appointment creator without Customer creation | Denied | Denied in registration | Existing Customer booking with full selection permissions |
| Customer editor or assigned reader only | Denied | Denied in registration | Requires independent booking authority |

## Identity and disclosure

Given name and surname are required and limited to 80 characters each. The database normalizes names to NFC, trims and folds whitespace, rejects controls, lowercases trimmed email and strips ordinary presentation separators from international telephone numbers. Both contacts are optional for walk-ins. The returned profile describes the submitted person. An authorized operator can review up to ten tenant matches per keyset page, identified by Customer UUID, name, optional last four telephone digits and independent name/email/telephone agreement flags. Both contact flags identify a shared contact combination. Create-only registrars receive the same blind review shape regardless of existing records.

The operator may select an identified existing Customer for booking or explicitly confirm creation of a distinct Customer. Relatives may share names and contacts. The decision creates no Account, verification claim, permanent family link, consent or external message.

## Transactions and recovery

`reserve_review_registration` validates the profile and signs the normalized values, fixed registration domain, tenant, current actor and request UUID with the database's private HMAC key. Only the restricted signing function uses the existing secret. `reserve_register_customer` checks current authority, signature and any original receipt, serializes competing requests on the same actor/tenant/key and calls the existing M5 unverified-Customer helper. Customer, profile and registration evidence commit together. The actor-attributed append-only receipt records the Customer UUID, operator, membership, key, protected fingerprint and database time. The managed Postgres creator retains the same ADMIN-only grant as the booking executor, with SET and INHERIT disabled. The existing access audit vocabulary covers membership and invitation events. Registration needs one durable event and recovery record.

`reserve_registration_receipt` performs a read-only lookup by original actor, tenant, key and proof. The browser durably stores only the key and proof under the subject and tenant before submission. A miss permits re-entry, fresh review and explicit same-key confirmation of the original normalized profile. An unequal proof blocks resubmission. Identical committed requests recover the original ID and time. The Worker retries only serialization/deadlock responses using the same decision. All other uncertain responses keep the recovery record.

## Booking and adoption

Registration success displays the new reference. Continuing selects that Customer and enters the M6.15 Service, Location and named-practitioner workflow. Capacity conflicts, dismissal and mandatory evidence leave the Customer intact. Booking still needs a fresh signed offer, separate key, explicit confirmation and M4 transaction. The dedicated commercial disclosure decision and explicit on-behalf evidence collection remain open.

Local acceptance covers standard and custom roles, tenant and session withdrawal, duplicate signals, exact replay, concurrency, rollback, Customer attribution through completion and browser recovery. For rollout, rehearse the populated v47 upgrade, obtain independent review and coordinate a single Website-owned adoption. To withdraw the feature, disable new registrations and retain authorized receipt reconciliation and existing Customer records.

The next bounded Customer-management extension should allow authorized correction of tenant-private contact details with `customers.update`, revision checks and an actor-attributed change record. Identity merging, global identity, booking admission modes, guest abuse protection, capacity providers, No Preference, contention, Windows variability, manual accessibility, hosted Account integration and manager-configured no-show grace remain separate decisions.
