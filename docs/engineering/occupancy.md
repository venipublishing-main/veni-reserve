# Practitioner occupancy (M3.8)

The named and No Preference server readers resolve busy time after the existing M3 RPC authorises the Reserve OAuth session, tenant and eligible Staff Member. Reception can receive availability outcomes. The data source receives the tenant and Staff IDs from the verified projection. The authenticated user ID identifies the caller and carries no implicit Staff identity. External source identifiers and connections belong to the server-side composition.

## Connection and adapter contract

This build has two unconnected source categories. Its registry explicitly returns a null appointment binding and an empty external calendar list. No other operational busy source is currently authorised. The synthetic registry in `tests/fixtures/occupancy.ts` is used only by tests. Live integrations must replace the server composition when enabling a source. The registry must load every enabled blocking calendar for the exact tenant and Staff Member. A failure to enumerate them must throw.

| Boundary | Contract |
| --- | --- |
| Registry | Resolves the verified subject to one optional canonical appointment adapter and zero or more blocking calendar adapters. Each binding includes the same subject, a unique category-scoped source key, the maximum accepted snapshot age in milliseconds, and a reader bound to its trusted configuration. |
| Query | Tenant, Staff Member, absolute half-open coverage in UTC epoch milliseconds, and the M3.7 database evaluation instant. Named reads use the practitioner's local date. No Preference discovers the practitioner dates intersecting the requested location date and reads a single combined window per practitioner. |
| Response | Echo the complete query, category and source key. Report source health, observation instant, actual continuous coverage and complete intersecting intervals. The binding owns pagination and verifies configuration and upstream subject scope. |
| Result | Source diagnostics and mirror linkage stay inside the server. Each successful reader gets a decision, such as `busy`, or usable starts and provisional Staff assignments. Raw provider errors, event metadata and source keys are omitted. |

A source must select **all events intersecting the window**, including events that started before it. Use `occupied_start < query.end AND query.start < occupied_end`. Return full intervals. The envelope starts at the first unambiguous candidate minute minus the resolved before-buffer and ends at the last unambiguous candidate minute plus duration and after-buffer. Each day uses its pinned IANA timezone. Practitioner and location dates can differ.

| State | Scheduling effect |
| --- | --- |
| `NOT_CONFIGURED` | A successful trusted registry lookup verifies that the category is disabled. It adds no busy time. |
| `COMPLETE` | Matching subject, category, source, query, freshness, coverage and valid intervals permit evaluation. An empty complete response represents a checked, free interval. |
| `STALE` | Source reported stale, or observation age exceeds its server-defined maximum. Age equal to the maximum is accepted. |
| `INCOMPLETE` | Source reported partial data, or its coverage misses either end of the request. |
| `UNAVAILABLE` | Lookup or source failed, a configured source claimed to be disabled, identifiers disagree, or the response is malformed. |

Any failed lookup or unhealthy configured source suppresses otherwise bookable starts for that practitioner with `occupancy_unavailable`. Positive hours cannot bypass the failure. No Preference may still assign another eligible practitioner. If none qualifies and a potentially available practitioner has unknown occupancy, the aggregate returns `occupancy_unavailable`. Negative exceptions and M3.7 policy retain their existing priority.

## Conflict evaluation

For each source, reject reversed, zero-length or non-integer bounds. Sort and union overlapping or adjacent intervals, keeping source-specific reports internally. A second union across sources represents binary Staff occupancy. An adapter can attach a verified `mirrorOfAppointmentId` from its server-owned mapping. Reports keep those links separate from the binary union. A mirrored event still blocks new bookings. An unrelated event at the same time also blocks. Titles, event descriptions and attendee lists have no role in this contract.

The shared evaluator calculates start minus before-buffer, service end from duration, and occupied end from service end plus after-buffer. It checks half-open overlap on absolute instants. A busy event ending exactly when candidate occupancy starts permits the appointment. A one-millisecond overlap blocks it.

M3 working periods are confined to one practitioner-local day. A candidate whose buffers or duration cross that day boundary fails with `outside_staff_hours`. Ambiguous/nonexistent wall-time endpoints and invalid elapsed spans at offset transitions return `invalid_local_time`. Busy **events** may span either boundary and retain their original absolute endpoints. Supporting cross-day appointment occupancy requires multi-day schedule coverage and transition-safe grid evaluation.

## M4 handover

- Implement the appointment binding over canonical committed Appointments. The Ledger's VR-135 identifies SCHEDULED, CHECKED_IN and IN_PROGRESS as capacity-consuming. M4 owns the lifecycle predicate. CANCELLED releases capacity. COMPLETED and NO_SHOW remain historical. A future enabled, unexpired hold needs its own authoritative policy and atomic expiry handling.
- Compute occupied bounds from the appointment's saved start, assigned Staff, duration and before/after-buffer snapshots. Later Service edits apply to new bookings. Rescheduling must release the old assignment and acquire the new one atomically. Cancellation and other lifecycle changes must be visible on the next committed read.
- Pin registry bindings and source data to the evaluation as-of instant throughout a request. A complete snapshot covers all selected calendars and pages at the accepted watermark. Set source-specific age limits from the connection's approved freshness policy. Refuse a commit when a mandatory source cannot meet that policy. Re-read current configuration, watermarks and eligibility at commit. A third-party calendar can change independently after its last observed version.
- Inside the booking transaction, reauthorise the caller, recheck entitlement where required, recompute the booking window and effective schedule, and validate actual occupied bounds. Re-evaluate No Preference at the submitted absolute start and verify the final practitioner before writing. Serialize competing writes per tenant and capacity subject or enforce a database exclusion constraint on blocking half-open ranges. Retry conflicts from a fresh snapshot.
- For a future move, ignore only the specific canonical appointment being changed and its positively verified mirrors for the same tenant and Staff. Other overlapping events must survive. Rebuild the union from canonical/source detail before applying that exception. Never infer a mirror from matching time, title or attendee data.

This slice adds server code and test adapters. M4 supplies appointment persistence, commit-time concurrency protection and lifecycle decisions. A later calendar integration supplies connection management, synchronization and freshness policy. The existing database grants, RPCs and Website migration ledger are sufficient for M3.8.
