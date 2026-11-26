# M6.4 Appointment detail review

Operators open the same tenant-scoped Appointment document from Today or Calendar Day, Week and Agenda. A direct visit or refresh obtains a new workspace document and a fresh detail read. Calendar entry state and tab-local preferences retain the view, local date and opaque filter IDs, scoped to the subject and tenant. Detail data lives in component memory. The source URL and return state carry no customer names, references or contact details. Responses use the workspace's private, no-store headers.

## Read and disclosure contract

The Worker accepts GET on `/api/workspace/tenants/{tenant}/appointments/{appointment}`. It checks the current Account session, expected browser subject and tenant context, then calls `reserve_appointment_detail` using the caller's token. The database independently evaluates canonical Reserve client approval, session, consent, active membership, active tenant and `tenant.read` on its transaction snapshot. A later transaction sees committed withdrawals. The view refreshes on request, on becoming visible and every minute while visible. A retired document discards pending responses.

| Fields | Required authority | Data returned |
| --- | --- | --- |
| Core Appointment | `appointments.read_all`, or `appointments.read_own` and a current verified link to the assigned active Staff member | Booking reference, current revision, service start and end, current business timezone and booking source |
| Service and recorded terms | Core access | Committed service name, duration, preparation and recovery at the current Appointment revision. A subsequent catalogue edit leaves these values intact. |
| Practitioner and Location | Core access | Recorded practitioner and Location names on the Appointment. Own-scope authorization checks the currently assigned Staff ID. |
| Lifecycle and confirmation | Core access | Separate current lifecycle and confirmation values |
| Primary participant | Core access plus `customers.read_all`, or `customers.read_assigned` and the verified link to this Appointment's practitioner | Given name of the canonical primary participant. Booker identity, booking contact, contact destinations and profile IDs are excluded. |
| Commercial information | The accepted ledger defines reporting and billing capabilities for their own purposes. It provides no per-Appointment price disclosure grant. | Price, currency, discounts and payments are omitted for every role. |
| Operational history | Core access plus `audit.read` | Canonical event time, revision, allowlisted actions and resulting lifecycle or confirmation when applicable. Ten events per page in ascending revision order. |
| Actor attribution and additional personal information | The accepted permissions provide no detail-view grant. | Operator and public principal identities remain in the canonical journal. Raw snapshots, private notes, clinical data, form answers, marketing records and unrelated Appointments are excluded. |

Calendar enumeration separately checks Calendar capabilities. A foreign, missing or unassigned Appointment returns the same unavailable projection for an otherwise eligible caller. The older M4 operator read retains its own all-scope contract and now explicitly checks `tenant.read`. The detail UI never calls the mutation engine or receives the M4 operator DTO.

The history cursor pairs the last displayed revision with the observed Appointment revision. The RPC fetches at most eleven rows using the history primary key and returns at most ten. A concurrent revision produces a refresh prompt. Both the Worker and the UI project the allowlist. Dependency failure clears the displayed information and offers refresh.

## Website migration adoption

Keep Website Account at `6678951395e3fec86b5eaf8103df342cbd1ee57d`. The accepted 30-version integrated foundation ends at `20261125035248`. The local installer checks that exact manifest and each predecessor before applying the following Website adoption candidates.

| Ledger position | Version | Responsibility |
| --- | --- | --- |
| 31 | `20261125063000` | Today, verified Staff links and narrow readers |
| 32 | `20261125124957` | Terminal withdrawal fence and keyed establishment. Retire every open v31 assignment with `upgrade_reverification`. Managers verify intended pairs again. |
| 33 | `20261125130104` | Operational Calendar |
| 34 | `20261125180459` | Keyed-only creation and authenticated-only delegate ACLs |
| 35 | `20261126044556` | Persist an explicit manager decision before establishment, bind it to its Staff/member pair and retire pending decisions on permanent withdrawal |
| 36 | `20261126044836` | Read-only detail projection and explicit tenant capability on the historical M4 read |

In v34, an establishment transaction that lost to withdrawal could roll back before recording its key. After reinstatement the database had no surviving record of that earlier decision. In v35, explicit verification records a decision using POST on the existing Staff-link resource. POST carries a client-generated decision key used only to reconcile this verification. The database returns a separate random creation key. PUT must present that server-issued key for the same tenant, manager and pair. A caller cannot preconstruct a valid establishment request before verification commits. Retry uncertain establishment with the original key. A pending or uncertain preparation must be reconciled before treating it as a verified decision. A retired key cannot be rearmed. A manager verifying the pair again uses a new key. Unkeyed creation stays closed and revocation requires the exact assignment ID.

The decision, assignment and terminal transition share the existing per-tenant write fence. Temporary suspension pauses establishment. Revoking membership or archiving Staff retires the applicable decision. A committed assignment remains recoverable under the established receipt contract. Keep the database protections in place during an application rollback. Disable new assignment creation for clients that cannot prepare a decision. Website owns sequencing and adoption in its canonical ledger. [Preliminary Staff-link review and adoption runbook](m6-4-staff-link-review.md)

## Verification evidence

The populated rehearsal inventories existing assignment evidence, settings, Appointments and related business data. It verifies the v32 retirement and historical attribution, v33 authority comparison and v34 ACL correction. It recovers a pre-v35 committed receipt, exercises temporary suspension and permanent withdrawal of prepared decisions, checks unrelated practitioners/businesses, then compares populated data before and after v36. The contention suite uses separate PostgreSQL connections and waits for a real lock dependency in both commit orders for both terminal transitions. It retries the original unsuccessful key and the private creation delegate after reinstatement. A fresh authorized manager decision remains effective.

The direct Auth/PostgREST suite reads real canonical rows for all five role classes, all six lifecycle states, independent customer and audit capabilities, reassignment, revoked client, consent and session, membership withdrawal, suspended/archived tenants and stable history pagination. The public HTTP booking suite reads an Appointment created through the M5 transaction after testing lost-response recovery with an empty operator registry. The workspace journey exercises operator and public-origin displays, navigation, responsive layouts, scoped disclosure and recovery. CI retains separate workspace screenshots.

### Local authenticated performance

Twenty warm loopback PostgREST requests per case, after two warmups, against a synthetic business with 24 Appointments and a revised Appointment with more than two history pages. Response sizes are UTF-8 JSON bytes. Measurements include authentication and serialization.

| Scope and page | Bytes | p50 ms | p95 ms |
| --- | ---: | ---: | ---: |
| All, initial | 1,574 | 79.94 | 101.67 |
| All, history continuation | 1,564 | 121.90 | 146.29 |
| Own, initial | 1,550 | 173.69 | 226.73 |
| Own, history continuation | 1,540 | 273.48 | 304.59 |

The authenticated continuation executed in 87.80 ms with 4,206 shared buffer hits. An isolated ordered history scan used the history primary key, read eleven rows in 0.10 ms and hit three buffers. The full RPC includes permission evaluation. A second clean local replay, concurrent with browser and validation workloads, measured p95 of 96.01/285.77 ms for all-scope initial/continuation and 423.51/642.14 ms for own-scope. The small clean dataset selected a sequential scan with a bounded sort. CI prints its own timings and plans.

### Browser evidence

[Desktop](evidence/m6-4/detail-desktop.png) · [Tablet](evidence/m6-4/detail-tablet.png) · [Mobile](evidence/m6-4/detail-mobile.png)

## Review decision

Submit this slice for independent local engineering and security review. The next bounded management slice should expose one authorized confirmation transition through M4, with expected revision, idempotent receipt recovery, immutable audit evidence and an explicit conflict/reload journey.

The original No Preference latency, same-tenant booking write contention, manual assistive-technology assessment, production Account integration, Website migration adoption and VVB activation retain separate gates. The historical Windows connection and browser timeouts, corrected custom-role reload and 57 standalone informational database advisor findings remain recorded. [M6.3 engineering evidence](m6-operational-calendar.md)
