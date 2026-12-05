# Staff-only practice qualification

The review base is Reserve #80 at `dffb2f9002b439f99c7c892abe43e07aabe9837a`. The synthetic practice has one manager and two reception desks. The local Worker uses disposable GoTrue, PostgREST and PostgreSQL.

## A. Windows incident register

| Observation | Evidence and open question |
| --- | --- |
| Booking HTTP 503 / SQLSTATE 57014 | Authenticated SQL cancellation recurred in catalogue setup and booking review. A 503 alone cannot identify SQL cancellation, deadline or transport failure. Recover the original receipt before retry. |
| Start Service timeout | The historical history-row wait expired. The specific transition, revision, history read and render still need correlation. |
| Appointment detail connection refused | A Worker listener also failed startup in this rehearsal. The original refusal occurred during a journey and needs its own listener and port evidence. |
| Confirmation redirect | Bounded session expiry can redirect a receptionist. The historic incident lacks matching session and request timestamps. |
| Staff preparation 401 | Repeat the original fixture with a fresh and a returning session, current role and a deliberate withdrawal control. |
| Contact correction | Historical 30-sample Windows median 500 ms, p95 2,989 ms and max 4,052 ms exceed the ordinary mutation p95 objective. Correlate repeat edits and verify one receipt per original key. |
| Manager context/capacity 503 | Interactive replay reached manager setup and recorded catalogue 503s under load. Host CPU and PostgreSQL counters describe concurrent load. Individual causal attribution remains open. |

A separate Windows Edge cold-navigation probe reproduced a customer-search input loss on all 12 page loads. The server-rendered field accepted four characters before the change handler attached. Hydration then cleared the value and left Find customer disabled. The Clients and Booking pages now use the shell's existing readiness state before showing interactive customer fields. All 12 corrected searches retained the input and returned HTTP 200. This finding explains the disabled search observed in the M6.24 working-day replay. The earlier six incidents keep their independent dispositions.

The Worker adds an opaque request ID, RPC count and timing for Account, context, RPC and total Worker time. Nested intervals overlap. Provider time includes transport. Use PostgreSQL execution measurements separately. The local observer records CPU, free memory, block I/O, waits, commits, rollbacks and deadlocks. It excludes query text and request data.

The Master Product Ledger requires ordinary reads p95 ≤500 ms (VR-1087), ordinary mutations ≤1,000 ms (VR-1088), representative public slot search ≤2,000 ms (VR-1089) and authoritative commits ≤2,000 ms (VR-1090). The five-second transport deadline remains in force. [Master Product Ledger](https://docs.google.com/document/d/1fgeRZ7bUbO4G-Hq0S22rlnM6XpykCuUFnM4d42IQJdg/edit)

## B. Original workloads and two-desk reliability

The historical writer returned `reviewed_creation_required` on v55. The original M4 harness replayed against v30. At width ten, 12/40 independent bookings committed and 28 exhausted three attempts, exactly matching the historical result. Median was 4,892 ms and p95 was 5,221 ms. There were 108 attempts and 96 serialization/deadlock aborts. Scarce capacity admitted three, with four conflicts and 33 unavailable. Mixed-workload setup stopped at an unavailable authoritative commit.

A separate EXPLAIN measured 16,592 ms / 49,322 shared hits for aggregate, 727 ms / 5,694 hits for named and 4.6 ms for indexed occupancy. Investigate sharing booking-window and timezone computations and batching eligible-staff projections under the same RLS contract. Compare all assignments and rejection reasons before adopting a replacement. Retain the generation fence and allocation exclusions. Staff-only admission and named selection restrict features. A qualified throughput ceiling remains outstanding.

The reviewed writer used two authorized receptionists and two practitioners. In four ten-way batches it committed 11/40. Each submission had an original-key receipt probe. Of the 29 unrecorded operations, 28 ended with SQLSTATE 40001 and one with PT503. Across four measured batches there were 70 retries. Batch tail times ranged from 8.2 to 17.4 seconds including retries and receipt recovery. During sampling the host reached full CPU with nine concurrent database lock waiters and zero database deadlocks. A ten-candidate impact read after the workload exceeded the statement deadline; the review page now bounds each RPC at three candidates. The working-day workflow and mixed/held-capacity tests are separate from these measurements.

A second fully instrumented original M4 replay again committed 12/40 at width ten. The cold independent batch took 10,938 ms. Measured p50/p95/max were 4,384/6,471/6,472 ms with 0.62 commits/s, 96 serialization aborts and 28 exhausted retries. Scarce capacity committed 4/40 (11 capacity conflicts, 25 unavailable). Mixed operations committed 12/12 and the separate-tenant control 8/8, in both cases with retries.

Run `node local/workspace/desk-workload.mjs .tmp/qualification-stack` on the disposable v56 installation. Two authorized receptionists review, commit and recover original receipts once per minute for 25 minutes. They also exercise completion and cancellation. The manager submits a revision-checked configuration operation every third interval. The report separately measures first attempts, warmed operation latency, receipt probes, retry counts, actual appointment states and classified errors. An uncertain receipt stops the exercise. The review PR records the measured outcomes and concurrent host load.

The M3 bulk switch affects unmeasured synthetic roster creation only. Each staff member gets the two service and two location links and the same time-zone-specific week. Timed reads use the original one warmup, seven samples, simple/complex profiles and authenticated deadline. [Original M3 measurements](../m3-performance.md) · [Original M4 measurements](../m4-performance.md)

## C. Account continuity

Website is pinned to `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The interactive browser serves its sign-in and consent pages on the origin registered with disposable GoTrue. Each desk signs in separately and returns via the Worker PKCE callback. Each Worker session lasts at most 300 seconds and requires explicit reauthentication. Scope recovery by subject, tenant and original operation. A tab journal survives refresh. Browser restart recovery requires a qualified durable reference. Four real browser sessions completed sign-in. Three authorized operators exercised live scope, foreign-tenant denial, network interruption, refresh, natural idle expiry, explicit reauthentication, a fresh browser context and central consent withdrawal. The active desk sampled access eleven times during the real idle interval. A committed invitation response was deliberately lost at the browser. After fresh sign-in the same original key returned the same receipt. Account owns production session lifetime, renewal, live withdrawal and key custody. A representative shift remains a human and operational gate.

## D. Practice operations

Calendar offers a three-candidate, keyset-paged impact review. Continue through empty batches when the next cursor exists. The current working week, positive exceptions, closures and occupied booking buffers inform the decision. Detail supplies authorized customer information and reviewed move, reassignment or cancellation. Follow-ups have an actor, original key, appointment revision and schedule basis. Tracked visits can be revisited after resolution.

Correct an ordinary role by withdrawing the membership and issuing a fresh targeted invitation. The same verified account must accept. Check the unchanged membership ID, audit trail, current permissions and separate practitioner link. Only system Reception and Staff roles qualify.

| Mandatory dependency | Required evidence before enabling affected services |
| --- | --- |
| Location hours | Versioned local intervals and closures checked at commit. |
| Room capacity | Explicit quantity and occupied ranges with atomic allocation. |
| Shared equipment | Unit or counted pool shared across practitioners. |
| External diary | Qualified freshness and atomic exclusion, or disjoint inventory with one writer. |

Require the practice owner to identify actual constraints per service. Missing mandatory providers continue to deny booking.

## Database boundary review

The new NOLOGIN, NOINHERIT, NOBYPASSRLS impact role can select the listed appointment columns and insert immutable follow-up rows. It has no appointment update or delete grant. PostgreSQL 17 can retain a creator-admin membership for postgres with inherit/set disabled. The two public wrappers use invoker rights. Their two private definer routines have empty search paths and authenticate current tenant authority. The internal access and impact evaluators use invoker rights; application roles cannot call them directly. The retained team executor rechecks the original issuer, required capabilities, live recipient identity and recorded withdrawal before reinstatement. Restricted role reassignment and receipt replay operate through the canonical team function. The authority verifier inspects owners, ACLs, policy names and membership after installation.

### Current release comparison

| Eligible | Simple p95 ms / timeouts | Complex p95 ms / timeouts |
| --- | --- | --- |
| 5 | 2,512 / 0 of 7 | 3,164 / 0 of 7 |
| 20 | 8,033 / 6 of 7 | 8,127 / 5 of 7 |
| 50 | 8,042 / 7 of 7 | 8,108 / 7 of 7 |
| 100 | 8,043 / 7 of 7 | 8,015 / 7 of 7 |

Timed revalidation is an engineering workload. Compare against the public-search objective as a necessary performance check. It does not measure a deployed customer journey. A timeout duration represents an unavailable result.
