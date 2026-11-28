# Named availability profiling

## Authority and operational terms

The v45 time-only RPC delegates to the named day with the original practitioner. On a day with options, the named day evaluates the destination schedule and service day, applies the M3 minute predicate and M4 buffered occupancy exclusion, then calls the M4 assignment resolver for the first offered start. That last call repeats the schedule, service day, minute predicate and occupancy reads. The roster RPC and the historical receipt reader have independent paths.

The candidate takes one stable PostgreSQL statement snapshot for day projection, including authority, appointment revision, source requirements, timezone, day, recorded terms, grid, labels and occupancy. It builds the first assignment from this authorized day with the same private snapshot constructor used by M4. Eligibility and occupancy belong to the transaction that reads them. A separate volatile check evaluates the first offered start against the live commit clock after projection. Earliest and latest are inclusive. An empty result has no proposed assignment or live first-start check.

Concurrent schedule edits, authority withdrawal or occupancy changes can commit while a preview is in flight. The preview describes its read snapshot. Subsequent operations check the newly committed state. A preview carries no allocation. Each commitment resolves the assignment from its own current data, checks the exact start, current authority, revision, capacity and equal terms, and computes the expected review digest inside the existing transaction. It shares only the construction of the resulting assignment and the live window check with preview. The historical v45 interface remains receipt-only.

## Migration and rollback

Website owns adoption of the single forward candidate `20261128035927` after the accepted 45-version ledger and Website dependency `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The populated upgrade checks all pre-existing routine definitions and owners, grants, role membership, policies and operational records. Two existing function bodies change. Three postgres-owned invokers with an empty search path are added. Only the lifecycle executor can call the private day projection. The lifecycle and booking executors can call the assignment constructor and live clock check under their existing RLS. Data API roles have no execution grant on these helpers. The separate local guest-booking fixture grants the same two dependencies to its existing NOLOGIN commit executor under guest RLS. Its transport cannot execute either helper. The Website candidate has no dependency on guest-fixture roles.

An approved rollback would restore the accepted private `named_move_day` definition from version 44 and `resolve_booking_assignment` from the M4 lifecycle migration in one compensating transaction, then drop the three helpers. Ownership and ACLs of the replaced functions must be preserved. Website would record the compensation as a new ledger entry. The candidate contains no operational data changes. Rehearse updated and historical receipt recovery on a populated disposable copy before shared adoption or rollback.

## Reproducing the comparison

Use the pinned Node, pnpm, Supabase CLI, Website and Arcana checkouts from the complete CI job. Set `stack` to a new disposable loopback project directory. The setup asserts the canonical base ledger and the ordered prefix before installing each remaining version.

```bash
node local/practitioner-schedules/prepare.mjs .tmp/website "$stack" --complete .tmp/arcana
pnpm exec supabase start --workdir "$stack" -x realtime,storage-api,imgproxy,studio,postgres-meta,mailpit,edge-runtime,logflare,vector,supavisor
for path in integration/veni-publishing/supabase/migrations/*.sql; do
  file=${path##*/}
  version=${file%%_*}
  if [[ "$version" > 20261125035248 && "$version" < 20261128035927 ]]; then
    node local/workspace/install-agenda.mjs "$stack" "$file" || exit 1
  fi
done
node local/workspace/named-preview-profile.mjs "$stack"
```

For the fixed-revision commit control, run the same command with `--commit-control` against a fresh disposable v45 fixture. It alternates versions on one moderate dense day and rolls back each measured decision.

The comparison uses real Reserve OAuth sessions, serializable booking writes, recurring split shifts, two services and locations per tenant, a fixed evaluation clock and a separately controlled commit clock. It captures v45 definitions before installing the candidate on the populated disposable database. Blocks run in v45, candidate, candidate, v45 order. Each block discards its first request and measures the next 15 for each operation. Both arms use the same rows, IDs, sessions, dates, routes and query order. The sparse target day has one destination appointment and the dense day has ten. Overlap pairs start one additional authorized sparse read under the same or the other tenant. Read responses are compared in full, including ordered starts, labels and review digest. The reviewed recovery response is compared to its original receipt, even after subsequent writes. Separately, the populated upgrade times 30 exact legacy No Preference receipt reads per version after two warmups, using a genuine M4 receipt created before v43. Commit controls alternate a genuine transfer and return using fresh request keys and the actual advancing revision. The populated rehearsal also executes the entire move function as the authenticated actor with identical rows, booking, expected revision, request key, digest and start in both arms. It rolls back each transaction after measuring the SQL call. This separates matched decision cost from the HTTP control that includes durable transaction completion.

The direct SQL control runs the same dense public RPC over a persistent loopback PostgreSQL connection with the real token claims and authenticated role. HTTP times include reading the whole PostgREST response. Their difference includes transport, connection pooling and serialization. Separate function counters and nested execution plans describe server work. Inclusive function times and nested plan times overlap and should not be summed. Timed HTTP samples exclude tracing. A failed RPC, timeout, unexpected response or parity difference stops the run. Requests are never retried.

## Measured results

Windows loopback, Node 24.17.0, PostgreSQL 17.11 and Supabase CLI 2.122.0. Each of the 16 paired workloads contributed two warmups and 30 measured primary requests per arm. There were zero timeouts and retries. The trace used a separate authenticated SQL invocation. The moderate dense date produced 69 distinct grid candidates and 37 offered starts.

| Fixture rows before timed work | Small | Moderate |
|---|---:|---:|
| Scheduled practitioners / total Staff records | 3 / 4 | 10 / 11 |
| Services / Locations | 2 / 2 | 2 / 2 |
| Eligibility links | 14 | 42 |
| Appointments / history / mutation receipts | 15 / 16 / 1 | 29 / 30 / 1 |
| Grid / duration (minutes) | 15 / 30 | 20 / 40 |
| Practitioner timezone | Africa/Johannesburg | America/New_York |

Every named workload had a lower candidate median in both block comparisons. Absolute latency varied substantially, including on the unchanged roster and receipt paths. The moderate roster median increased 13.2% while its p95 fell. For the direct SQL row, the byte count measures the compact JSON representation. HTTP bytes are measured response bodies. The durable move receipt gained one byte when its real revision crossed into two digits.

### Pooled elapsed time

| Workload | v45 median / p95 / max (ms) | Candidate median / p95 / max (ms) | Median reduction | Response bytes (v45 / candidate) |
|---|---:|---:|---:|---:|
| small time-only | 867.3 / 1,811.9 / 2,026.2 | 519.2 / 809.8 / 963.4 | 40.1% | 2415 / 2415 |
| small roster | 574.2 / 2,118.8 / 2,247.1 | 300.7 / 419.9 / 431.2 | 47.6% | 255 / 255 |
| small sparse | 996.8 / 2,832.4 / 2,939.2 | 783.2 / 1,552.1 / 1,735.8 | 21.4% | 2370 / 2370 |
| small dense | 1,646.1 / 2,627.2 / 3,316.8 | 827.1 / 1,370.5 / 1,373.7 | 49.8% | 1965 / 1965 |
| small same tenant overlap | 1,394.7 / 2,636.5 / 3,083.5 | 862.4 / 1,464.9 / 1,698.8 | 38.2% | 1965 / 1965 |
| small independent tenant overlap | 1,122.0 / 2,255.0 / 2,492.9 | 764.3 / 1,132.5 / 1,144.8 | 31.9% | 1965 / 1965 |
| small reviewed receipt | 119.9 / 236.0 / 240.8 | 107.7 / 162.2 / 163.6 | 10.2% | 365 / 365 |
| moderate time-only | 744.7 / 1,386.8 / 1,493.0 | 436.9 / 930.1 / 1,017.8 | 41.3% | 2058 / 2058 |
| moderate roster | 841.9 / 1,714.1 / 2,244.1 | 953.2 / 1,276.4 / 1,289.6 | -13.2% | 850 / 850 |
| moderate sparse | 1,368.0 / 3,216.9 / 4,372.5 | 717.3 / 1,425.5 / 1,506.4 | 47.6% | 2013 / 2013 |
| moderate dense | 1,090.1 / 2,627.3 / 3,267.0 | 753.3 / 1,417.4 / 1,493.8 | 30.9% | 1608 / 1608 |
| moderate same tenant overlap | 1,508.2 / 4,420.3 / 6,174.3 | 730.2 / 1,408.4 / 1,462.9 | 51.6% | 1608 / 1608 |
| moderate independent tenant overlap | 1,501.2 / 2,867.9 / 2,975.0 | 645.4 / 1,215.5 / 1,334.1 | 57.0% | 1608 / 1608 |
| moderate reviewed receipt | 140.0 / 223.9 / 234.4 | 114.1 / 171.2 / 177.9 | 18.5% | 365 / 365 |
| moderate dense direct SQL | 1,148.5 / 2,198.6 / 2,398.4 | 647.5 / 908.8 / 1,081.9 | 43.6% | 1509 / 1509 |
| small commit | 891.8 / 1,575.5 / 2,447.1 | 843.6 / 1,176.3 / 1,763.4 | 5.4% | 365–366 / 366 |

### Median per 15-request block (ms)

| Workload | First v45 | First candidate | Second candidate | Second v45 |
|---|---:|---:|---:|---:|
| small time-only | 1,004.8 | 553.6 | 518.6 | 654.6 |
| small roster | 901.0 | 287.7 | 305.7 | 309.1 |
| small sparse | 1,441.3 | 1,169.7 | 698.9 | 955.6 |
| small dense | 2,261.5 | 879.2 | 732.0 | 1,330.9 |
| small same tenant overlap | 2,027.0 | 1,091.9 | 745.6 | 980.3 |
| small independent tenant overlap | 1,547.4 | 777.6 | 721.7 | 974.2 |
| small reviewed receipt | 147.4 | 121.1 | 104.0 | 101.8 |
| moderate time-only | 991.3 | 529.8 | 404.8 | 625.4 |
| moderate roster | 1,175.1 | 1,004.5 | 939.0 | 789.1 |
| moderate sparse | 2,080.5 | 896.4 | 695.7 | 967.3 |
| moderate dense | 1,960.5 | 1,040.7 | 662.3 | 951.8 |
| moderate same tenant overlap | 2,871.1 | 762.5 | 603.0 | 921.2 |
| moderate independent tenant overlap | 1,706.9 | 826.2 | 573.4 | 979.8 |
| moderate reviewed receipt | 151.7 | 131.7 | 96.9 | 100.4 |
| moderate dense direct SQL | 1,787.5 | 733.6 | 575.2 | 957.5 |
| small commit | 1,134.4 | 959.1 | 785.2 | 804.5 |

### Authenticated PostgreSQL trace

| Function (nested work included) | v45 calls / ms | Candidate calls / ms |
|---|---:|---:|
| `reserve_named_move_day` | 1 / 1,375.4 | 1 / 1,388.3 |
| `require_move_authority` | 1 / 60.8 | 1 / 45.3 |
| `authenticated_session_user` | 867 / 1,108.4 | 498 / 1,035.0 |
| `appointment_authority` | 45 / 759.9 | 27 / 852.6 |
| `schedule_access` | 30 / 486.9 | 15 / 273.1 |
| `read_practitioner_schedule` | 4 / 180.9 | 2 / 121.5 |
| `read_availability_day` | 2 / 147.1 | 1 / 105.7 |
| `read_service_day` | 2 / 423.6 | 1 / 243.6 |
| `booking_minute_reason` | 70 / 75.2 | 69 / 183.8 |
| `check_move_terms` | 1 / 66.0 | 1 / 51.3 |
| `resolve_booking_assignment` | 1 / 623.6 | 0 |
| `booking_assignment_snapshot` | 0 | 1 / 242.4 |
| `require_live_booking_window` | 0 | 1 / 0.6 |
| `move_display` | 2 / 0.3 | 2 / 0.3 |
| `move_digest` | 1 / 0.5 | 1 / 1.7 |

In the separately traced grid query, constructing the 69 distinct instants took 0.545 ms on v45 and 0.509 ms on the candidate. The complete grid query, including the minute predicate, occupancy and caller RLS, took 343 and 609 ms respectively. The underlying indexed appointment access visited 12 rows once and consumed 277 and 517 ms respectively, including RLS. These are single instrumented samples. The second full M4 lookup accounts for 624 ms inclusive in the v45 function trace. The shared constructor took 242 ms inclusive on the candidate. The caller still performs all per-start predicates and retains the initial schedule read for timezone and error precedence. The trace shows why summing nested function times would overstate the saving.

At the moderate dense median, HTTP versus direct authenticated SQL measured 1,090 versus 1,149 ms on v45 and 753 versus 648 ms on the candidate. The distributions include database and host variation. The negative v45 difference prevents treating this subtraction as a transport-only timing.

The populated Linux rehearsal on commit `e9d04f4` also exercised the historical v42 No Preference receipt through the v45 receipt-only interface. Its v45 median / p95 / maximum were 30.2 / 30.7 / 30.8 ms. After upgrade these were 37.3 / 38.1 / 40.7 ms. Both returned the exact original 101-byte response. On that same runner the identical serializable move before transaction end measured 409.7 / 506.2 / 506.8 ms and 504.3 / 512.8 / 517.5 ms respectively. Both controls used two warmups and 30 measurements per version with zero retries or timeouts. This populated upgrade necessarily measured v45 first. The loopback control below independently checks the move in both orders. [Populated rehearsal log](https://github.com/venipublishing-main/veni-reserve/actions/runs/46107164108/job/140862380101)

The balanced Windows fixed-command run gave v45 block medians of 872 and 846 ms, with candidate medians of 819 and 998 ms between them. Over 30 measured decisions per arm, v45 median / p95 / maximum were 854 / 1,162 / 1,523 ms. The candidate gave 871 / 1,155 / 1,287 ms. The median rose 2.0%, p95 fell 0.5%, and every rolled-back decision returned the same 350-byte JSON receipt. Both arms had zero retries and timeouts.

**Recommendation.** Adopt the preview change for independent M6.14 review. Each sequential and overlapping named workload improved in both comparison orders. Every matched read preserved its complete result and byte count. Time-only preview improved through the same shared path. The controls support a preview-specific benefit. They provide mixed evidence on commitment latency, including the slower one-way CI result, and do not establish a commitment speedup.

## Independent gates

No Preference at 20, 50 and 100 practitioners, same-tenant write contention, positive connected Location capacity and shared resources, Windows variability, manual assistive technology, hosted Account integration, canonical Website adoption and guest abuse protection each retain a separate release gate. Public admission modes, customer identity, tenant-private Customer records and manager-configured no-show grace retain their accepted contracts. M6.15 Operator Appointment Creation follows independent M6.14 review.
