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

The comparison uses real Reserve OAuth sessions, serializable booking writes, recurring split shifts, two services and locations per tenant, a fixed evaluation clock and a separately controlled commit clock. It captures v45 definitions before installing the candidate on the populated disposable database. Blocks run in v45, candidate, candidate, v45 order. Each block discards its first request and measures the next 15 for each operation. Both arms use the same rows, IDs, sessions, dates, routes and query order. The sparse target day has one destination appointment and the dense day has ten. Overlap pairs start one additional authorized sparse read under the same or the other tenant. Read responses are compared in full, including ordered starts, labels and review digest. The reviewed recovery response is compared to its original receipt, even after subsequent writes. Separately, the populated upgrade times 30 exact legacy No Preference receipt reads per version after two warmups, using a genuine M4 receipt created before v43. Commit controls alternate a genuine transfer and return using fresh request keys and the actual advancing revision. The populated rehearsal also executes the entire move function as the authenticated actor with identical rows, booking, expected revision, request key, digest and start in both arms. It rolls back each transaction after measuring the SQL call. This separates matched decision cost from the HTTP control that includes durable transaction completion.

The direct SQL control runs the same dense public RPC over a persistent loopback PostgreSQL connection with the real token claims and authenticated role. HTTP times include reading the whole PostgREST response. Their difference includes transport, connection pooling and serialization. Separate function counters and nested execution plans describe server work. Inclusive function times and nested plan times overlap and should not be summed. Timed HTTP samples exclude tracing. A failed RPC, timeout, unexpected response or parity difference stops the run. Requests are never retried.

## Independent gates

No Preference at 20, 50 and 100 practitioners, same-tenant write contention, positive connected Location capacity and shared resources, Windows variability, manual assistive technology, hosted Account integration, canonical Website adoption and guest abuse protection each retain a separate release gate. Public admission modes, customer identity, tenant-private Customer records and manager-configured no-show grace retain their accepted contracts. M6.15 Operator Appointment Creation follows independent M6.14 review.
