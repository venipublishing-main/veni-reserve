# M4 transaction performance and contention

Ten concurrent same-tenant requests for independent Staff/time allocations committed **12 of 40** measured submissions. The other 28 reached the three-attempt serialization retry limit. Each scarce-slot batch still produced exactly one valid commitment. Independent capacity can therefore become unavailable under write contention even when scheduling rules permit it. The tenant fence and serializable transaction are part of the correctness proof. Optimising the roster query alone will not remove this contention. [Acceptance decisions](m4-acceptance.md)

## Method

The operator implementation is `f523869934cc6a055558d7f78f730f6b6acc0416`. The [harness](../../local/practitioner-schedules/engine-performance.mjs) runs genuine OAuth requests through loopback PostgREST on PostgreSQL 17.11, Docker Desktop, Windows 10.0.19045, Intel Core i5-6500 at 3.20 GHz, four logical CPUs and Node 24.17.0. Every scenario discards one full warm-up batch and measures four fresh batches. Each named or No Preference sample includes HTTP, SQL, serialization retries and the application receipt check. The fixture grows one tenant progressively. Cache state, accumulated rows and background host load are uncontrolled. Nearest-rank p95 is the maximum for small samples. These are bounded observations for synthetic Staff-only capacity.

"Independent" submits distinct Staff/time requests in one tenant. "Scarce" submits distinct keys for the same Staff/time. "Mixed" submits one cancel, one move and one create with independent destinations. "Two tenants" runs two simultaneous named creates against separate generation rows. That workload has 20 eligible Staff in the first tenant and one in the second. Commit throughput uses successful submissions divided by total measured batch wall time. Setup, warm-up, state audits and plan collection are excluded.

| Scenario | Staff | Concurrent | Samples | Median / p95 ms | Commits | Capacity conflicts | Retry exhausted | Aborted attempts¹ | Commits/s |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| named | 1 | 1 | 4 | 328 / 336 | 4 | 0 | 0 | 0 | 3.05 |
| no preference | 1 | 1 | 4 | 368 / 406 | 4 | 0 | 0 | 0 | 2.66 |
| named | 2 | 1 | 4 | 387 / 392 | 4 | 0 | 0 | 0 | 2.59 |
| no preference | 2 | 1 | 4 | 507 / 539 | 4 | 0 | 0 | 0 | 1.94 |
| independent | 2 | 2 | 8 | 467 / 843 | 8 | 0 | 0 | 4 | 2.49 |
| scarce | 2 | 2 | 8 | 489 / 844 | 4 | 4 | 0 | 4 | 1.21 |
| named | 5 | 1 | 4 | 506 / 582 | 4 | 0 | 0 | 0 | 1.85 |
| no preference | 5 | 1 | 4 | 919 / 951 | 4 | 0 | 0 | 0 | 1.08 |
| independent | 5 | 5 | 20 | 1168 / 1324 | 12 | 0 | 8 | 36 | 2.39 |
| scarce | 5 | 5 | 20 | 1249 / 1881 | 4 | 16 | 0 | 16 | 0.52 |
| named | 10 | 1 | 4 | 633 / 664 | 4 | 0 | 0 | 0 | 1.55 |
| no preference | 10 | 1 | 4 | 1623 / 1686 | 4 | 0 | 0 | 0 | 0.61 |
| independent | 10 | 10 | 40 | 1126 / 1444 | 12 | 0 | 28 | 96 | 2.36 |
| scarce | 10 | 10 | 40 | 3416 / 5718 | 4 | 36 | 0 | 36 | 0.17 |
| named | 20 | 1 | 4 | 778 / 839 | 4 | 0 | 0 | 0 | 1.26 |
| no preference | 20 | 1 | 4 | 2169 / 2298 | 4 | 0 | 0 | 0 | 0.45 |
| mixed | 20 | 3 | 12 | 1110 / 1879 | 12 | 0 | 0 | 12 | 1.66 |
| two tenants named | 20 | 2 | 8 | 464 / 1363 | 8 | 0 | 0 | 4 | 1.61 |

¹ Counts actual PostgREST responses with serialization/deadlock SQLSTATE. The database adapter normalises those aborts to a retry signal. The counter includes the last aborted attempt of exhausted submissions. All 196 measured submissions returned a classified outcome. 104 committed, 56 met a capacity conflict and 36 exhausted retries. No ambiguous response, explicit SQL timeout or generic transaction-unavailable result occurred in this run. Future generic failures cannot be classified as timeouts from the safe API response alone.

## Attribution and release implications

At 20 Staff, a separate authenticated `EXPLAIN (ANALYZE, BUFFERS)` measured **72.589 ms** for a named Service-day projection (4,269 shared hits), **1,491.039 ms** for the aggregate projection (21,894 hits), and **848.245 ms** for the complete named writer in a rolled-back serializable transaction (14,319 hits). All three reported zero shared reads. A separate canonical occupancy lookup chose the GiST exclusion index and took **0.394 ms** on this fixture. This evidence supports two separate investigations.

1. Profile the per-Staff and per-local-date Service-day calls in aggregate SQL. Each call re-enters authorisation, eligibility and timezone resolution, and the result includes nested day data. Buffer hits and wrapper times establish total cost. They do not isolate the individual contribution of timezone conversion, authorisation or JSON construction. Compare a set-based projection against the full parity and custom-role matrix.
2. Measure generation-row and predicate-lock conflicts separately. The configuration test samples the waiting lock through `pg_locks.waitstart` and identifies its blocker through `pg_blocking_pids`. The local config-versus-create and config-versus-move checks observed lock ages of 100 ms and 119 ms. Each observed lock age is a lower bound under an intentionally held lock, distinct from request latency. The independent-tenant test commits tenant B before releasing tenant A's gate. The two-tenant benchmark nevertheless observed four serialization aborts, so different fence rows provide no guarantee against serializable retries for other dependencies. Profile those conflicts before proposing narrower locks. Preserve global ordering when a move crosses capacity subjects.

The previous **Windows M3** aggregate preview had p95 near 3.8 seconds at 20 eligible Staff, 10/14 timeouts at 50 and 14/14 at 100. The M4 writer workload at 20 has different business data and measures commits. The earlier 50/100 release blocker remains open. **Windows M4.3** recorded 528–815 ms for six successive two-practitioner No Preference moves in its final run. The prior **GitHub Ubuntu M4.3** job separately recorded 222, 214, 211, 209, 208 and 211 ms. M4.4 runs a compact independent Linux measurement in CI (one warm-up and two measured batches per case). Each environment's numbers belong to its own workload. [M3 measurements](m3-performance.md) · [Earlier GitHub runner](https://github.com/venipublishing-main/veni-reserve/actions/runs/45135916732/job/137562024361)

### GitHub runner measurements

The separate M4.4 compact run used Linux 7.0.0-1014-aws, a four-CPU Intel Xeon 6975P-C runner, Node 24.22.3 and PostgreSQL 17.11. Four independent requests across two rounds all committed; median / p95 was 139 / 307 ms. Four same-slot requests in two batches produced two commitments and two capacity conflicts at 183 / 307 ms. The six mixed operations all committed at 268 / 458 ms with six aborted attempts across the two batches. There were no exhausted retries or reported timeouts in this small runner matrix. The full 10-way result above was measured on Windows. [Compact Linux benchmark log](https://github.com/venipublishing-main/veni-reserve/actions/runs/45331262222/job/138232780396)

## Reproduce

Use the pinned Website checkout at `6678951395e3fec86b5eaf8103df342cbd1ee57d`, the repo's pinned Node/pnpm/Supabase tooling and an unused disposable stack directory. The [CI workflow](../../.github/workflows/ci.yml) gives the exact install, configuration, local startup, data-preserving upgrade and teardown commands. The integration suites provision and withdraw synthetic clients in the Website registry and set the fixture clock and must run sequentially within the same stack.

```sh
node local/practitioner-schedules/engine-acceptance.mjs "$stack"
node local/practitioner-schedules/engine-parity.mjs "$stack"
node local/practitioner-schedules/engine-performance.mjs "$stack"
```

Use `--compact` for the CI workload. Run populated upgrade verification on a fresh `--through-m42` stack before these scripts. No production benchmark or distributed release SLA follows from these measurements.
