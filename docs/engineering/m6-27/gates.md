# M6.27 independent review register

The [measured implementation](https://github.com/venipublishing-main/veni-reserve/commit/8213d71ecbeda041bfe86e6184bbc3bb9e2e24f1) ran on [Ubuntu with Chromium, workerd, Account, PostgREST and PostgreSQL](https://github.com/venipublishing-main/veni-reserve/actions/runs/48769166722/job/149928542100). [Raw aggregate timings and counters](qualification.json) exclude identities, payloads and secrets. The evidence commit changes documentation only. The subsequent browser regression correction changes test timing boundaries only. Use [draft #84](https://github.com/venipublishing-main/veni-reserve/pull/84) for its separate final-head rerun, regression jobs and independent review status.

Both ten-wave runs released two reviewed independent intents together. Each run produced 20 appointments, 50 transitions, 70 matched receipts and a further known receipt after restarting a Worker, browser and PKCE session. Audit queries found 70 revisions per roster, no missing history or outbox, no missing creation request and no active overlap. Each second Worker handled 61 POSTs including recovery. No independent intent was exhausted. The HTTP requests came from the browser session. Contact correction and manager saves used rendered controls and visible acknowledgements. No sustained four-hour claim is made for this transport.

| Measured p95 in ms | Two practitioners | Five practitioners | Objective |
| --- | ---: | ---: | ---: |
| Named day search | 164 | 156 | 2,000 |
| Review | 174 | 160 | 500 |
| Receipt read including settlement | 81 | 96 | 500 |
| Creation including admission and original receipt | 566 | 552 | 2,000 |
| Slowest verified lifecycle class | 351 | 361 | 1,000 |
| Contact correction through visible result | 288 | 296 | 1,000 |
| Manager grace change through visible result | 129 | 129 | 1,000 |

Each action timer spans the browser request, operator validation, context, any admission and internal retries. Verified mutation timers include the matching receipt. Search and review are separately initiated operations. The four duplicate tabs were deliberately refused while the peer completed. The single-connection gateway returned PGRST003 under deliberate overload. Neither refusal belongs to the independent throughput sample. Ten health observations passed. Fault-injection controls were separate from the latency distribution.

## Failures retained

* The first Linux build had a type-only import error. The [first rehearsal](https://github.com/venipublishing-main/veni-reserve/actions/runs/48765919670) exposed the shared lifecycle receipt path. A validated prior fingerprint now returns before mutation admission.
* The [pause test](https://github.com/venipublishing-main/veni-reserve/actions/runs/48767844919) encountered seat_busy when it attempted to reopen before retiring a paused permit. The procedure now settles first. The [second-process test](https://github.com/venipublishing-main/veni-reserve/actions/runs/48768221983) intercepted a background GET. Only POSTs are routed to the peer now.
* [Populated v54 on the evidence commit](https://github.com/venipublishing-main/veni-reserve/actions/runs/48770236589/job/149932186896) measured only the last RPC against the old five-second minimum. Account and context now consume part of that same budget. Both assisted-creation and reception recovery tests now require a real intercepted key, HTTP 503, a 4.8–6.2 second Worker duration and a 4.8–8.2 second browser request. The before/after commit and original-key checks remain.
* Earlier disposable Windows checks saw a blocked receipt fence exceed the observation window and a workspace setup HTTP 503 after Account login. Cause remains open. Linux is the measured environment. No general Windows remediation or Windows reliability claim.
* Preserve the [M6.26 controls, overload and earlier failures](accepted-m626.json). Commercial ten-way concurrency, No Preference performance and manual assistive-technology acceptance remain independent.

## Decisions

| Gate | Engineering assessment |
| --- | --- |
| Local engineering | Pass for the measured implementation. Require green final-head checks and independent review. |
| Production-compatible coordination | Pass for the tested local contract. Hosted role, gateway headers, clock, TLS and quota behavior remain unverified. |
| Bounded staff-only reliability | Pass for representative two-desk Linux runs only. No hosted capacity or human-shift inference. |
| Account continuity | Automated baseline passed. Production policy and human workstation acceptance pending Account. |
| Canonical adoption | Hold for Website forward map, role review, release pin and populated shared rehearsal. |
| R0 and recovery | Hold for measured headroom, plan, private access, archive cadence and named independent custody. |
| Request hosted execution | No-go until all owner references and the rollback lead are recorded. Ian's separate approval would still be required. |
| VVB activation | No-go. Practice decisions, downtime ownership, capacity and external diary transition remain open. |

See the [transport and local preview](installation.md), [source and capacity review](restricted-stage.md), [change and rollback record](change-record.md) and [practice sheet](../m6-25/practice-decisions.md).
