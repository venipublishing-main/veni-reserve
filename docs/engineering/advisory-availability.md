# M5.2 advisory date and time

## Customer read

The Alder Clay Studio loopback page extends the [M5.1 catalogue](published-catalogue.md) through provisional time selection. Its base is [PR #52](https://github.com/venipublishing-main/veni-reserve/pull/52) at `fdd5c8b68b2fb82e106491591e8d5e7d05fe6af1`. Ledger §15.8–15.9 and VR-171–173 require computed opportunities, private conflict reasons, provisional selection and unambiguous local presentation. The [M3 acceptance](m3-acceptance.md) and [M4 acceptance](m4-acceptance.md) records govern scheduling and allocation.

Send a loopback GET to `/catalogue/{slug}` with the published generation in `version`, Service and Location IDs, one named `staff` or `mode=NO_PREFERENCE`, and one Location-local `date`. Optional `start` is a whole-minute UTC epoch millisecond value. Every selected-time link reads the date again. The customer experience ends with “No Appointment has been made. The selected time is provisional.”

| Response | Meaning |
| --- | --- |
| 200 | Exactly `generation, selection, date, timezone, locale, starts`. Sorted unique absolute starts round-trip to the requested date. An empty array represents a successfully evaluated date. No Preference carries the mode without an assignment. |
| 404 | Invalid, stale, withdrawn or unentitled selection. A validated slug offers a link to begin again. |
| 503 | The selection is still published but the required scheduling decision is unavailable. The customer can retry the date. |
| 429 or 414 | Admission or request-length limit. Overload includes a retry interval. |

## Authority and consistency

The listener uses a random-password database login with execute access to one private availability function. No operator session, administrative proxy or anonymous scheduling RPC is involved. A non-login, fixed-search-path definer has publication-bound RLS and scoped column grants. Its read uses one PostgreSQL statement snapshot.

1. Call the M5.1 catalogue to verify the slug, ACTIVE tenant, generation, Account entitlement and complete selection. The catalogue and date reader share one structural Staff roster helper. Account remains authoritative for the business-specific publish capability.
2. Require the M4 tenant gate, Location declaration and Service-at-Location declaration. Operational hours, single-capacity Location or required Resources block a proposal while the M4 writer lacks those allocations. A missing Staff policy or required external source excludes the affected candidate. A healthy alternative can supply a time. An unresolved source with no verified alternative returns unavailable.
3. Read the latest pinned practitioner schedule, service overrides, effective notice and horizon and database clock. Include current uncancelled absences, Location closures and positive grants overlapping each practitioner day that intersects the Location date. A grant retains its original timezone and grid anchor. Enumerate actual grid anchors and use the M4 `booking_minute_reason` predicate with the M3 `booking_window` for coverage, buffers, DST and inclusive start bounds. The reader never executes a booking transaction.
4. Check the stored `appointments.occupied` range with the canonical `consumes_capacity(status)` predicate. Exact half-open overlap includes prior-date starts and preserves historical buffers. SCHEDULED, CHECKED_IN and IN_PROGRESS consume capacity. CANCELLED, COMPLETED and NO_SHOW release it. Confirmation has no effect. Named selection binds one person. Delegated selection returns the union across all eligible people within budget.
5. Check expiry before returning. A second fresh catalogue statement revalidates publication, selection and entitlement after the calculation. The projection has no positive cache. A subsequent commit can invalidate any displayed time. Refresh retains valid upstream selections and offers updated times. Civil dates and times use the published locale, Location IANA zone and offset. Repeated Location clock labels keep distinct absolute values. M4's conservative practitioner-day and ambiguous-practitioner-time restrictions still apply.

## Work and admission limits

| Boundary | Local envelope |
| --- | --- |
| Input | 512-character request target, allowlisted single-value keys, one real date in 2000–2100, authoritative booking window |
| Roster | M5.1 catalogue caps and at most 20 eligible practitioners. Oversized rosters fail as a whole. |
| Computation | Up to 26 elapsed hours per Location date, 32 current exceptions per practitioner/day, 1,200 candidate anchors and 256 returned starts. Overflow discards the result. |
| Database | Two transport connections, 2.4 s database statement timeout, 400 ms connection/acquisition budget, 2.7 s driver query deadline. One private day query followed by one catalogue RPC with a 1.5 s deadline. |
| Listener | Two concurrent evaluations. Sliding ten-second window with 40 admitted requests per socket peer/business and 80 total. Forwarded identity is ignored. Quota history is bounded and process-local. |

These limits apply at the only customer-callable availability endpoint. The database also enforces date, roster, work and result bounds inside the private projection. The fixture explicitly provisions Staff-only capacity and distinct 20/30-minute grids. Load fixtures also use 15 minutes. Hosted use needs authoritative source registration, distributed admission and concurrency budgets, trusted gateway identity and representative mixed-load testing. Website owns migration adoption. Website and Account must agree operational publication and revocation propagation. Earlier [full No Preference availability](m3-performance.md) and [same-tenant write contention](m4-performance.md) remain separate release blockers.

## Verification and reproduction

Use a fresh disposable stack from the pinned CI workflow through the M4.3 lifecycle upgrade. The local SQL lives outside Website's ledger. The production booking gate serves 503, no-store and noindex. The artifact test scans both build outputs for the fixture, listener credential and function markers.

```sh
npm install --prefix .tmp/edge --no-audit --no-fund --ignore-scripts playwright-core@1.56.1
node local/published-catalogue/acceptance.mjs .tmp/stack --edge
node local/practitioner-schedules/engine-parity.mjs .tmp/stack --published
node local/published-catalogue/server.mjs .tmp/stack
```

Omit `--edge` on a runner without installed Microsoft Edge. The catalogue and advisory suites use real HTTP, PostgreSQL and PostgREST. They compare the delegated union with M3, check all six booking relations before/after customer selection, and use authenticated operator create, decline, move and cancellation to change future reads. Separate historical fixtures exercise sub-minute and previous-day occupancy. The original 19-case M4 run retains its original workload. A second pass compares customer membership in each projected day with the M3 preview, M4 predicate and real commitments. For one-minute grid horizon equality, that pass narrows working hours to fit the customer result cap.

Separate Edge acceptance uses 1280×860 and 390×844, keyboard focus, date navigation, empty and failed sources, upstream changes and provisional selection. The integrated browser run books the selected time through the authenticated writer, refreshes the page to verify recovery and cancels the synthetic booking. Screenshots are written to `.tmp/edge-evidence`.

### Windows loopback measurements

PostgreSQL 17.11 on Docker Desktop, Intel i5-6500. Each row uses two warm-ups and seven measured GETs. At this sample size empirical p95 is the maximum. The independent database probe uses `EXPLAIN ANALYZE` on the day statement through the restricted login. Listener median measures request processing and response construction outside the two upstream reads. HTTP measures end-to-end time including both. All durations are milliseconds. The last column counts unavailable responses across all nine requests. Source-required and over-cap failures are expected. Each benchmark GET makes two database-backed reads.

| Workload | Eligible staff | HTTP median / p95 | DB probe | Listener median | JSON bytes | Unavailable |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| named | 1 | 46.6 / 50.4 | 55.326 | 0.176 | 519 | 0 |
| no preference | 1 | 47.1 / 62.3 | 46.383 | 0.171 | 480 | 0 |
| named | 2 | 46.7 / 61.8 | 53.325 | 0.151 | 519 | 0 |
| no preference | 2 | 59.5 / 63.3 | 57.741 | 0.199 | 522 | 0 |
| named | 5 | 47.4 / 61.8 | 52.825 | 0.188 | 519 | 0 |
| no preference | 5 | 76.5 / 81.8 | 70.944 | 0.152 | 690 | 0 |
| named | 10 | 48.4 / 59.8 | 48.535 | 0.195 | 519 | 0 |
| no preference | 10 | 93 / 94.5 | 96.128 | 0.209 | 690 | 0 |
| named | 20 | 46.7 / 60.6 | 51.403 | 0.142 | 519 | 0 |
| no preference | 20 | 124.7 / 128.7 | 136.201 | 0.154 | 690 | 0 |
| cross-zone | 20 | 154.2 / 166.6 | 154.666 | 0.198 | 687 | 0 |
| dense canonical occupancy | 20 | 46.6 / 61.9 | 59.838 | 0.149 | 334 | 0 |
| required external source | 20 | 29.4 / 32.1 | 17.289 | 0.195 | 23 | 9 |
| complete roster over cap | 21 | 31.2 / 32.7 | 28.123 | 0.139 | 23 | 9 |

The dense case contains five genuine operator bookings for the named tutor. The cross-zone case projects Johannesburg schedules into New York. The 20-person workload has overlapping schedules and deduplicated starts. It does not establish worst-case latency for disjoint rosters, many dated grants, mixed reads/writes, distributed authorization or hosted infrastructure. At eight simultaneous reads the listener admitted two and returned six retryable 429s. The draft PR's CI run binds the separate runner output to the tested commit.

## M5.3 handover

Carry the published business slug and generation, Service and Location IDs, named Staff ID or explicit No Preference, selected absolute start, Location timezone and date. Retain these through separately authorised Customer, Participant, question and policy/consent work. Recheck authority and advisory availability on return. If the time disappears, preserve valid inputs and offer refreshed choices. Any future public commitment requires its own approved principal, identity, privacy, consent, idempotency and transactional capacity checks. Time selection creates no hold.
