# Operator rescheduling

An operator can move the date or time of a Scheduled appointment from its detail page. Selecting a start and reviewing the comparison leave both slots untouched. Confirming the move keeps the same appointment, booking reference, customer, participants, confirmation and origin. The original buffered interval remains reserved until the transaction commits. These decisions follow VR-133, VR-143, VR-159, VR-233, VR-234 and VR-329 in the [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit).

## Authority and preview

Both private delegates and public invoker RPCs enforce Reserve product admission, a current Account session and consent, active membership and tenant, and the capabilities `tenant.read`, `appointments.read_all` and `appointments.update_all`. Previewing a day and committing a new decision also require `availability.read_all` or `availability.manage_all`. Checking an existing receipt requires the appointment capabilities. The legacy M4 reschedule delegate now also checks `tenant.read` before entering its replay path.

The Worker accepts a booking, revision and optional ISO civil date on its private move-day route. The day belongs to the assigned practitioner. The database obtains all assignment identifiers and the single occupancy exclusion from the authorized appointment. It applies the M3 service day, dated exceptions, per-period grid and buffered minute predicate, plus canonical half-open occupied ranges. Required external, location or resource inputs without an authoritative provider fail closed. The response contains alternative absolute starts and authorized operational labels and policy fields. Schedule contents, busy appointments, participants and prices stay private.

## Review, commitment and recovery

The screen compares the recorded booking with the proposed start and its applicable timezones. The move is limited to the same practitioner, service and location. A difference in effective price, currency, duration or either buffer requires separate terms review. The database checks these fields during preview and in the serializable transaction, including against the actual M4 result. A change to a reviewed label, timezone, booking grid, notice or horizon invalidates the review. The digest binds the tenant, appointment, revision, practitioner-local day, business timezone and operational snapshot to a three-minute database-clock bucket. The current and immediately preceding buckets are valid, giving a review between three and six minutes of validity. Every commitment rechecks capacity at its precise proposed instant.

The same subject- and tenant-scoped decision journal saves the booking, expected revision, operation key, fixed assignment IDs, absolute start and review digest before sending. Lookup uses the canonical actor-scoped M4 receipt and full fingerprint. An absent receipt enables an explicit identical retry. Later appointment changes and expiry of the original preview allow recovery of an already committed matching receipt. A failed or stale proposal leaves the original appointment and its allocation available.

M4 owns the tenant fence, assignment resolution, buffered interval transfer, immutable before/after history, canonical event time, receipt and pending `appointment.rescheduled` outbox event. The workspace wrapper verifies the resulting material and reviewed terms before the same transaction may commit. The browser refreshes its detail after a definitive decision and Today and Calendar read the canonical appointment.

## Database adoption and verification

Website owns the candidate `20261127045452_reserve_workspace_rescheduling.sql`, version 43 following the accepted 42 and Website dependency `6678951395e3fec86b5eaf8103df342cbd1ee57d`. It adds two invoker RPCs, their lifecycle-executor delegates and four private helpers. It updates the historical rescheduling guard and the workspace capability projection and grants the lifecycle executor read access to six duration and buffer columns. The populated upgrade compares data, function definitions and owners, grants, policies and role memberships. The integrated installer checks the ordered ledger before and after the addition.

The complete database job exercises genuine operator and public bookings, independent connections, contention, rollback, and actor-scoped receipt recovery. Its timing logs give two warmups and 30 measured requests per rescheduling scenario. The workspace browser job exercises selection, review, dismissal, subject switching, interrupted requests, interrupted responses and refreshed agenda projections.

## Next bounded extension and independent gates

A subsequent slice could support changing the named practitioner for the same service and location after a fresh eligibility, capacity and equal-terms check. A location change needs explicit review of the destination's timezone, hours and resources. A service change or repricing needs its own commercial-disclosure permission, affirmative approval of the replacement terms and an auditable decision about customer consent.

The M6.9 ledger amendments, manager-facing no-show grace control and independent gates for guest abuse protection, booking admission, customer identity, connected capacity providers, No Preference latency, same-tenant write contention, Windows variability, manual assistive technology, hosted Account integration and Website migration adoption remain open.
