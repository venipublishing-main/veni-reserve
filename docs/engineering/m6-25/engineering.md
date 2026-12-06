# M6.25 engineering handover

The review parent is Reserve PR #81 at `b54a0c6f7743e803e23f30fc525cfc00876784cf`. Its parent is `dffb2f9002b439f99c7c892abe43e07aabe9837a`. The local forward candidates extend the 56-version ledger to 58. Website owns adoption.

## Measurements

Seven measured reads per profile follow one warm-up. Timings below are end-to-end harness p95 for the original aggregate workload in milliseconds, simple / complex. The booking deadline and eight-second benchmark limit were unchanged.

| Practitioners | Original M3 | M6.24 v56 | M6.25 v57 | Timeouts original / v56 / v57, of 14 |
| ---: | ---: | ---: | ---: | ---: |
| 5 | 3267.91 / 1396.38 | 2512 / 3164 | 487.23 / 152.11 | 0 / 0 / 0 |
| 20 | 3762.23 / 3775.18 | 8033 / 8127 | 228.98 / 184.04 | 0 / 11 / 0 |
| 50 | 8011.46 / 8009.49 | 8042 / 8108 | 1005.70 / 315.82 | 10 / 14 / 0 |
| 100 | 8010.04 / 8008.13 | 8043 / 8015 | 303.19 / 712.19 | 14 / 14 / 0 |

The [v57 raw results](v57-availability.jsonl) retain named controls, cold calls, transport-inclusive database time, evaluator time and adapter calls. The [corrected historical comparison](https://github.com/venipublishing-main/veni-reserve/pull/81) identifies the intervening reference replay separately. These local measurements do not qualify public hosting.

The original M4 writer and its M6.24 v30 replay each committed 12/40 ten-way independent bookings. This milestone repeated that unchanged v30 writer and again observed 12/40 with 28 exhausted. Scarce capacity committed 4/40, returned 11 capacity conflicts and 25 unavailable. The control on two tenants committed 8/8. [Original-writer replay](original-writer-replay.jsonl)

The v56 reviewed writer committed 11/40, with 28 final serialization failures and one PT503. Retaining its exclusive generation update and changing projection only (v57) yielded 11/40, with 29 final serialization failures. [Reviewed-writer alternative](v57-reviewed-writer.jsonl)

## SQL and transaction design

The earlier plan spent 16.6 s on the aggregate versus 727 ms named and 4.6 ms on an indexed occupancy scan. The original writer replay here measured 6750 ms aggregate and 246 ms named at its recorded plan point. v57 calculates the eligible set, business configuration, booking window, recurrence, candidate timezone dates and intersecting exceptions in batches. The indexed occupancy contract stays in place. Workspace capability and schedule RLS lookups use a statement-local, live membership set. No authorization, schedule or offer survives a request as cached authority.

v58 tests a shared row lock on the existing generation for reviewed staff creation and lifecycle changes. Configuration change, proof retirement, public intake and provisional conversion retain incompatible writes. Each visit mutation locks its appointment. Serializable isolation, buffered exclusion, capacity checks, current consent and membership, original-key receipts, immutable history and outbox stay in the write transaction. The reference writer remains a historical benchmark. Do not promote the coordination change solely because a low-concurrency sample improves.

The optional private enrollment pins one site and two active membership identities checked at allocation; named selection and at most five active practitioners are required. Another active site or a sixth practitioner closes new allocation. Existing receipt lookup remains possible to currently authorized staff. Public admission is forced staff-only (or suspended). Mandatory source checks continue during assignment. The manager can continue configuring the practice. The two seat identities restrict operators; they do not limit the number of browser tabs an operator may open.

## Upgrade and reliability evidence

The v56 to v57 to v58 populated rehearsal compares all original Reserve table contents, routine owners, security modes, execution grants, policy changes and role memberships. A genuine pre-upgrade booking returns the same original receipt after both changes. The test compares all 8,640 minute decisions across two locations, two practitioner zones, spring/fall DST and an ordinary date, including candidate rejection reasons and ordered assignments. The v55 local inventory has 284 routines. The CI catalogue fixture adds `public.reserve_sample_catalogue(text,uuid,uuid,uuid,uuid,boolean)` to the same counting predicate. This sole fixture wrapper is excluded from the canonical ledger.

The [v56 two-desk raw file](v56-two-desk.jsonl) contains every wave and its final summary. The first v58 attempt stopped after eight waves, with fourteen recorded appointments and fourteen matching receipts, eleven write retries, a failed original-key lookup and one incomplete lifecycle. Its commit p95 exceeded 12 seconds. A second attempt stopped during setup with a Windows connection reset. Windows simultaneously had a WSL relay and Docker Desktop listening on the published port. An HTTP health read timed out at 127.0.0.1 while the same gateway answered 200 via 127.0.0.2 and from inside its container. This isolates one transport path; individual earlier failures still require correlation. The optional secondary-loopback diagnostic preserves the registered issuer, callback, five-second Worker deadline and all original-key checks. [Interrupted run](v58-primary-loopback-interruption.jsonl)

The accepted base's 300-second Worker session still requires explicit reauthentication. A synthetic four-hour Edge scenario includes hourly activity, idle periods, manager closure and impact review, cancellation, reconnection, browser restart and original-key reconciliation. Any interrupted attempt remains a failure. Automated evidence cannot establish that VVB staff accept the workflow.

[Account, Website and recovery decisions](authority-handovers.md) · [VVB inspection and decision sheet](practice-decisions.md)
