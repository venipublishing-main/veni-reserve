# M6.23 · Independent review record

The parent is Reserve #79 at `ca3bab07ed1c55881c48869262ec44d6cd5210de`. This candidate uses the pinned shared Website admission implementation at `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The [operating guide](m6-23-practice-operation.md) contains the configuration matrix, preview setup, human acceptance script and practice requirements. The [preserved audit](m6-closeout-vvb-operational-readiness-2026-12-05.md) contains the pre-change register and the two exact migration inventories.

## Authority and recovery

Named operator booking and moves now evaluate active operational staff, location, service and the three eligibility relationships independently of public listing. The canonical booking writer still evaluates notice, horizon, schedule, capacity, external requirements and the allocation fence at commit. Public conversion uses its existing public selection path. The manager explicitly declares whether an external diary, Location hours, capacity or Service resource is required. Configuring a requirement without a connected authoritative source prevents booking. There is no connected production resource adapter in this rehearsal.

The private practice history is tenant-scoped, attributed and append-only for application roles. Source and wording decisions use expected revisions and original operation keys. Catalogue, Staff identity, schedule, invitation, role, appointment and receipt authorities retain their existing records. Membership acceptance requires the intended verified Account email, a live admitted session and a valid invitation. Reception and assigned staff have separate roles. A business manager can withdraw desk access and correct a verified Staff link. Named operator booking can create a pending attendance confirmation when the manager enables it for that Service and Location.

## Populated migration rehearsal

The local v54 fixture committed a reviewed appointment before the v55 migration. The before/after comparison preserved data across 67 existing tables, all 274 existing routine owners, security modes and configurations, and 908 existing policy, ownership and grant records. Nine additional EXECUTE grants are enumerated in the checker. They cover four shared authority predicates for both new private executors and the existing capture-management predicate for the manager executor. An initial check rejected those additions. The corrected check asserts the exact additions alongside every historical privilege. The 55-version replay manifest records file names and normalized SQL SHA-256 digests in the working-day artifact.

## Measurements and incident classification

One Windows run at an intermediate v55 revision completed 20 paired Auth/PostgREST booking attempts including warmups. For each scenario, the first pair warmed the path and the following four pairs provided eight measured requests. All winners were verified in the database. Replayed receipts described the same appointments. A dated closure removed availability while preserving existing visits. Turning on a required equipment source prevented bookings.

| Auth/PostgREST round trip | Measured requests | p50 ms | p95 ms | Maximum ms | Serialization retries | Over five seconds |
|---|---:|---:|---:|---:|---:|---:|
| Different practitioners | 8 | 3,745 | 10,101 | 10,101 | 4 | 3 |
| Same practitioner and slot | 8 | 3,568 | 6,619 | 6,619 | 4 | 3 |

These times include network and retry time. PostgreSQL execution, browser click-to-visible contact updates and original-key recovery have separate measurements in the acceptance programs. Raw timings and screenshot artifacts belong to the commit that produced them. Earlier successful samples establish neither a five-second guarantee nor an explanation for earlier uninstrumented incidents.

| Windows incident | Finding and release disposition |
|---|---|
| Operator-booking HTTP 503 | Reproduced under paired load. In one pair both responses arrived after 8,023 and 8,291 ms. A further run logged PostgreSQL cancellation SQLSTATE 57014. This class is a measured performance/timeout failure. The original Windows incident lacks enough correlation to assign it the same cause. Keep independent and ten-way workload gates open. |
| Start Service timeout | Prior browser timeout remains unresolved until repeated real operator journeys include transport, receipt and lifecycle evidence. |
| Appointment detail connection refusal | An Edge detail navigation returned connection refused. In the follow-up, the Worker still served health with HTTP 200 after private context returned 401. The unauthenticated detail redirect reached the local Account consent UI on port 5193, outside the disposable Reserve listener. This is a separate observed transport dependency. Original incident correlation remains open. |
| Confirmation authorization redirect | The pilot deliberately caps the Worker session at 300 seconds. A real session expiry returned 401 and required another Account sign-in. The historic confirmation redirect has no matching session-age evidence. |
| Staff preparation HTTP 401 | Historical authority or session incident remains unresolved. The fresh-account invitation path was separately observed to require explicit workspace authorization. That client-side guard has been corrected. |
| Contact correction latency | Two Windows runs each used one warmup and five measured click-to-visible corrections. Median / p95 / maximum were 3,133 / 3,188 / 3,188 ms and 3,176 / 3,705 / 3,705 ms. Neither sample had a timeout or retry. Historic variability remains open. |
| Manager workspace context failures | During a loaded Windows rehearsal, context and capacity reads returned 503. Keep the five-second budget and exercise context recovery under representative multi-desk use. |

## Qualification and next milestone

The pull request records commit-specific CI and browser outcomes. Use the three historical Windows investigations, concurrency register and outstanding practice facts in the preserved audit together with these results. A passed CI job is automated synthetic evidence. Human manager, receptionist and assistive-technology acceptance each require an operator's own result.

| Gate | Decision criterion |
|---|---|
| A · Local engineering | Independent review of the exact draft, isolated security results, working-day evidence and data/authority comparisons across v54→v55. |
| B · Synthetic working day | Complete the uninterrupted chronological scenario and reconcile every uncertain or affected appointment. Record any exceeded budget or operator intervention. |
| C · Reliability and canonical integration work | Proceed on existing disposable environments. Correlate browser, Worker and PostgreSQL timings and receipts, qualify the original workloads, and prepare the Website-owned forward manifest. |
| D · Hosted synthetic | Hold for Website reconciliation, platform restore evidence, admission/session qualification, cost and separate authorization. |
| E · VVB staff-only | Hold for practice dependencies, private transport, measured service levels, independently witnessed operation and sign-off. |
| F · Approval-required public | Hold for verified guest delivery, published transport, entitlement and staffed request handling. |
| G · Instant public | Hold for the public gates plus publication, production capacity, contention and recovery qualification. |

The recommended next consolidated milestone is private-desk reliability and canonical adoption qualification. Include actionable affected-appointment handling, representative connected-resource decisions, the larger workloads and a timed shared restore review. Release decisions remain with their designated owners.
