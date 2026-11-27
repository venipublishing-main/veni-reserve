# Operator rescheduling authority

The Website-owned version 45 candidate changes one existing function body and marks that private receipt reader stable. The accepted version 44 ledger and Website commit `6678951395e3fec86b5eaf8103df342cbd1ee57d` are its dependencies.

## Caller and authority matrix

Base authority means a registered and approved Reserve OAuth client, a live user session and consent, active tenant and membership, `tenant.read`, `appointments.read_all` and `appointments.update_all`. Proposal authority also requires `availability.read_all` or `availability.manage_all`. Changing practitioner or reading the destination roster adds `staff.read`.

| Callable path and caller | Version 44 | Version 45 |
| --- | --- | --- |
| Worker POST appointment `reschedule`, including its exact retry, to `public.reserve_move_scheduled_appointment` | Reviewed named M4 move with proposal authority. Same service and location, equal recorded terms. | Same. Sole new operator reschedule path. |
| Worker POST `reschedule/receipt` to that same RPC | Base authority, original actor and full fingerprint. Lookup only. | Same. |
| Data API or authenticated SQL calling the public move RPC or `reserve_internal.move_scheduled_appointment` | Database checks the same conditions independently of the Worker. The private definer delegates only the named reschedule operation. | Same. |
| Worker GET `move-day` → `reserve_appointment_move_day` or `reserve_named_move_day`; GET `move-practitioners` → `reserve_move_practitioners` | Authenticated invokers with private lifecycle-executor delegates. Day requires proposal authority. Alternatives require roster permission. | Same. These reads produce options and consistency evidence. |
| Data API `public.reserve_reschedule_operator_appointment` → `reserve_internal.reschedule_operator_appointment`, also reachable directly by authenticated SQL | Base authority. A receipt miss could enter the M4 writer, including No Preference, service, location and terms changes. | Base authority and exact receipt replay only. A miss returns HTTP 409 `reviewed_rescheduling_required`. A different fingerprint for an existing actor key returns HTTP 409 `idempotency_conflict`. |
| `reserve_internal.change_appointment` | Private invoker owned by postgres. The lifecycle executor can supply the operation. Two delegates could supply `rescheduled`; the other lifecycle delegates fix other operations. | Only the reviewed delegate supplies `rescheduled`. Its EXECUTE grant and the other delegates are preserved. |
| `reserve_internal.resolve_booking_assignment` | Private invoker owned by postgres. Booking and lifecycle executors can resolve a named or automatic assignment for creation or the M4 transaction. | Same. Resolution alone writes no appointment. Public customer creation and No Preference creation retain their original contracts. |

The public RPCs are postgres-owned invokers. Authenticated callers can execute the public wrappers and their private definer counterparts. The lifecycle executor owns those private entry points. Authenticated, anonymous and service-role callers have no EXECUTE on the internal command or assignment resolver. The production Worker supplies a fixed RPC to the shared transport in `workspace-appointment-decision.server.ts`. Its rescheduling callback uses the reviewed RPC even though the generic M4 transport retains the old operation name for historical integrations. The inventory found no application dependency on legacy new writes.

## Receipt identity and review

Legacy lookup selects by tenant, current actor, rescheduled operation and original request key under the existing receipt RLS. It compares the stored versioned JSON fingerprint, including the original appointment, expected revision, nullable service and location, absolute start, selection, nullable practitioner and null review field. An exact match returns the stored appointment ID, operation and committed revision. The function reads only and contains no call to the command engine. Later assignment, pricing and appointment revisions cannot rewrite recovery evidence.

For new decisions the unkeyed version 44 digest binds the tenant, appointment, reviewed revision, local day, timezones, fixed service and location, destination identity, operational display and validity bucket. The exact selected instant is part of the final M4 fingerprint. Inside the same serializable transaction the wrapper and M4 recheck the named assignment, eligibility, buffered capacity and material terms and validate the digest against the committed assignment. The digest demonstrates consistency with a possible preview. It supplies neither identity nor proof of human review.

## Regression and measurement

The complete job replays M4 contention, rollback, No Preference moves and public parity on version 44. It then installs version 45 and runs current public booking and workspace journeys. New M5 operator moves obtain a real preview before submission, including before racing a public booking. The populated rehearsal creates three genuine M4 receipts at version 42, a version 43 time-only receipt and a version 44 reassignment receipt. It compares stored rows and catalogue authority across adoption, tests both callable interfaces and verifies current authority and exact historical replay.

The local comparison harness requires a fresh, disposable version 43 or 44 database and fails if appointments already exist. Each run uses the same fixture shape, dates, clock, sample order and two warmups plus 30 measurements. The sequential and overlapping time-only profiles run first on both versions. The overlapping workload issues one independent day read on a separate appointment in the same tenant per measurement. Version 44 then measures named selection and same-time reassignment. A separate fence scenario observes the M4 writer waiting for a row lock before holding it for a further 100 ms. All timed HTTP commits advance a real appointment revision. The SQL authority measurement includes an indexed receipt miss and the proposal capabilities in the authenticated database session. The day HTTP time includes authority, scheduling and transport. Results and commit-specific CI evidence are in the draft PR.

## Independent review

The recommended next bounded slice is diagnosis of the most expensive authorized named-day query on a representative synthetic roster, with a measured plan comparison before making any query changes. Existing No Preference scalability, same-tenant write contention, positive connected location/resource capacity, manual assistive technology, hosted Account integration and Website migration adoption remain independent gates. Guest abuse protection, configurable booking admission, tenant-private customer records, explicit linking, optional global identity and manager-facing no-show settings remain separate product requirements.
