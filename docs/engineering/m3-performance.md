# M3.10 local availability measurements

Tested implementation `480ba2c9f7d83db142ccf8322c48c99d6756bc89`. These are single-request observations for the fresh proposal facade on disposable infrastructure on 23 November 2026. [Benchmark harness](../../local/practitioner-schedules/benchmark.mjs) · [Fixture provisioning](../../local/practitioner-schedules/acceptance-fixture.mjs) · [Acceptance report](m3-acceptance.md)

## Method

Windows 10.0.19045, Intel Core i5-6500 at 3.20 GHz, four logical processors, Node 24.17.0, PostgreSQL 17.11 under local Docker/Supabase. The harness populated real M2 rows, eligibility relationships, schedules and policy through authenticated RPCs, then called the server facade through loopback PostgREST. Each size/profile/mode had one discarded warm-up and seven sequential measured samples (140 measured, 20 warm-ups). Percentiles use nearest rank; with seven samples p95 is the observed maximum. Host load varied during other local verification. Results are descriptive, with no production SLA.

- **Simple** uses a UTC Location and an ordinary November date, a 30-minute Service with zero buffers, no required Resources and healthy empty synthetic occupancy.
- **DST/resources** uses a second Location in New York on the 25-hour autumn transition day, a second 45-minute Service with 5/10-minute buffers, 48 synthetic busy intervals per Staff and two fixed required Resources. At sizes above one, the first practitioner's occupancy source is deliberately unhealthy. Named reads at this profile reject that practitioner; successful aggregate reads select a healthy alternative.
- Both profiles request the same UTC time of day on a trusted 15-minute grid. The first practitioner is pinned to UTC and additional practitioners to Johannesburg. Each request selects one exact Service/Location pair; each synthetic tenant fixture contains both. Warm-up and setup calls are excluded from query counts.
- Each measurement uses **one authenticated database RPC**. The DB column includes SQL execution, PostgREST, loopback gateway and response transfer. Adapter time measures the in-memory registry/fixture computations. The remaining time includes projection parsing, clocks, evaluation and wrapper overhead. Component percentiles are computed independently. The adapters have no network round trip. RSS is the maximum sampled end-of-request Node process RSS; it includes the runtime. It does not measure database memory or transient peaks.
- PostgreSQL's ordinary eight-second authenticated timeout remained enabled. A SQLSTATE `57014` cancellation is counted separately; elapsed time then measures the rejection path and no downstream adapter is consulted. An intentional unhealthy-source decision after a successful database read is separate from a SQL timeout.

## Results

All duration cells show median / p95 milliseconds. The calls column counts registry and fixture reads in the first measured request, excluding the single RPC; a cancelled SQL projection reaches zero sources.

| Eligible Staff | Profile | Selection | Total ms | DB RPC ms | Adapter ms | In-process ms | SQL timeouts / 7 | Calls | RSS MiB |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | Simple | NAMED | 89.93 / 110.30 | 88.44 / 108.80 | 0.02 / 0.03 | 1.49 / 1.94 | 0 | 3 | 77 |
| 1 | Simple | NO_PREFERENCE | 140.30 / 165.14 | 127.50 / 150.80 | 0.01 / 0.04 | 12.79 / 14.64 | 0 | 3 | 81 |
| 1 | DST/resources | NAMED | 79.03 / 118.84 | 77.58 / 117.32 | 0.04 / 0.09 | 1.48 / 1.87 | 0 | 5 | 82 |
| 1 | DST/resources | NO_PREFERENCE | 247.38 / 315.68 | 218.77 / 289.09 | 0.03 / 0.06 | 28.19 / 30.29 | 0 | 5 | 91 |
| 5 | Simple | NAMED | 242.73 / 326.83 | 241.57 / 325.57 | 0.01 / 0.04 | 1.35 / 3.07 | 0 | 3 | 91 |
| 5 | Simple | NO_PREFERENCE | 2451.04 / 3267.91 | 2416.47 / 3235.00 | 0.06 / 0.06 | 34.51 / 38.38 | 0 | 11 | 83 |
| 5 | DST/resources | NAMED | 177.81 / 384.18 | 176.12 / 382.75 | 0.06 / 0.09 | 1.37 / 2.37 | 0 | 4 | 83 |
| 5 | DST/resources | NO_PREFERENCE | 1102.90 / 1396.38 | 1051.06 / 1345.55 | 0.16 / 0.23 | 48.53 / 51.69 | 0 | 12 | 95 |
| 20 | Simple | NAMED | 132.99 / 178.58 | 131.53 / 176.93 | 0.01 / 0.02 | 1.27 / 1.63 | 0 | 3 | 95 |
| 20 | Simple | NO_PREFERENCE | 3257.83 / 3762.23 | 3205.28 / 3714.24 | 0.17 / 0.28 | 52.33 / 66.08 | 0 | 41 | 113 |
| 20 | DST/resources | NAMED | 73.82 / 79.37 | 72.65 / 77.96 | 0.06 / 0.08 | 1.34 / 1.46 | 0 | 4 | 110 |
| 20 | DST/resources | NO_PREFERENCE | 2751.88 / 3775.18 | 2688.80 / 3708.30 | 0.51 / 0.61 | 59.87 / 66.28 | 0 | 42 | 113 |
| 50 | Simple | NAMED | 67.69 / 80.32 | 66.60 / 78.91 | 0.01 / 0.01 | 1.33 / 1.56 | 0 | 3 | 116 |
| 50 | Simple | NO_PREFERENCE | 6620.79 / 8011.46 | 6523.48 / 8011.35 | 0.26 / 0.41 | 84.39 / 96.90 | 3 | 101 | 121 |
| 50 | DST/resources | NAMED | 70.72 / 80.95 | 69.56 / 79.75 | 0.07 / 0.08 | 1.12 / 1.26 | 0 | 4 | 120 |
| 50 | DST/resources | NO_PREFERENCE | 8005.71 / 8009.49 | 8005.61 / 8009.40 | 0.00 / 0.00 | 0.11 / 0.11 | 7 | 0 | 120 |
| 100 | Simple | NAMED | 64.99 / 84.08 | 63.35 / 82.85 | 0.01 / 0.03 | 1.22 / 1.67 | 0 | 3 | 112 |
| 100 | Simple | NO_PREFERENCE | 8006.80 / 8010.04 | 8006.69 / 8009.91 | 0.00 / 0.00 | 0.11 / 0.13 | 7 | 0 | 112 |
| 100 | DST/resources | NAMED | 66.69 / 91.10 | 65.46 / 89.82 | 0.08 / 0.14 | 1.20 / 1.48 | 0 | 4 | 110 |
| 100 | DST/resources | NO_PREFERENCE | 8007.03 / 8008.13 | 8006.91 / 8008.03 | 0.00 / 0.00 | 0.11 / 0.18 | 7 | 0 | 110 |

## Database evidence

The benchmark's 100-practitioner discovery join returned 100 rows in **0.284 ms**, planning 1.338 ms, 12 shared-buffer hits. PostgreSQL chose sequential scans on the small fixture tables and a hash join. The existing partial Staff–Service index orders tenant, Staff and Service; the unique relationship index begins with tenant and kind. Discovery alone omits the authorised Service-day projections and their per-date work.

A separate one-practitioner check used `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` on each public RPC with the authenticated role and a valid disposable Reserve user's session claims. The NAMED wrapper took 79.071 ms of PostgreSQL execution (4,229 shared hits, zero reads); the aggregate took 101.650 ms (4,821 hits, zero reads). Both plans present an outer Result node. These isolated executor times exclude HTTP and do not expose nested plan costs.

At 20 eligible practitioners, both aggregate profiles completed all samples, with p95s of 3.76 s and 3.78 s. At 50, 10 of 14 aggregate calls timed out. At 100, all 14 timed out. No named call hit the database timeout. The known unhealthy named practitioner produces the expected rejection. The most costly step at scale is the authorised database projection path. An inexpensive discovery join and a single HTTP query do not imply constant work: SQL re-enters the Service-day projection for discovered Staff and additional local dates. Attribution to a particular nested function needs profiling.

## Operating recommendation

Start a separately approved pilot benchmark at **one to five eligible practitioners per Service/Location**, including real occupancy, assigned Resources, concurrent proposals and changes to policy or bookings. Five is a conservative starting workload, not a measured service guarantee. The mixed-load simple profile already reached a 3.27 s p95 at five. For larger rosters, profile nested per-Staff authorisation, day projection and timezone work, then compare a set-based projection preserving the same permissions, structural gates and single snapshot. Repeat cold/warm, concurrent and mixed-tenant runs on representative infrastructure before choosing production limits.

Any future overload boundary must return an explicit unavailable outcome. Truncating discovery could hide a healthy alternative or change deterministic assignment. Increasing the database timeout would give a different operating envelope and would need separate assessment. All measurements used local infrastructure and synthetic data.
