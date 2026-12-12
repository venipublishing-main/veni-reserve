# M6.29 commercial activation candidate

## Scope and authorities

This draft stacks on Reserve PR #85 at `81d0a5176351097c62ef2e3cb4c2b9eac73c7889`. VR-M629-SYNTH-001 authorises a disposable pilot rehearsal with independent human duties. A production subscription, real mandate, price, entitlement policy and publication decision each need the responsible owner's approval.

| Step | Responsible party | Durable record and outcome |
| --- | --- | --- |
| Register and return | Veni Account | Ordinary Account registration, Reserve OAuth consent and product session |
| Start business setup | Reserve owner | Existing tenant bootstrap receipt, SETUP tenant and membership |
| Apply | Owner through the business overview | Original request key, organisation label and optional existing payer selected from the owner's eligible accounts |
| Verify a mandate | Independently appointed verifier | Evidence reference and digest, upstream organisation, immutable billing authority event and business/environment binding |
| Review and issue | Separate Commercial reviewer and consumer | Reviewed instruction and a finite pilot grant scoped to the exact business and workspace capability |
| Activate | Current Reserve owner | SERIALIZABLE transition to ACTIVE requires the consumed Commercial pilot instruction, verified live scope, current owner and unexpired policy. The installation is closed until the canonical READ COMMITTED sponsorship decision authorises opening. |
| Configure | Manager and invited employees | Existing settings, services, location, recurring hours, eligibility links, occupancy declarations and accepted reception memberships |
| Open reception | Owner | Two distinct eligible memberships, one location, one to five practitioners, explicit staff-only admission, a named desk and a bounded installation |
| Publish publicly | Website, Account and Reserve publication authorities | Independent published catalogue, publication entitlement and guest admission checks |

The billing organisation and Reserve tenant have separate IDs. A name is applicant-supplied display text. Only verified authority can bind the organisation. An owner with an eligible existing payer can select it, and the verifier rechecks its supplier and current owner. The three officer identities and database principals must be distinct. The review operation checks the live principal, assigned duty, conflict of interest, current applicant authority, original evidence and the applicable Commercial book authority. Reverification checks and reuses an existing verified payer and environment. The verification receipt pins the environment ID and the upstream verification reference. The private review console uses a dedicated individual loopback connection and parameterised calls. The applicant has access only to the owner setup endpoint. To inspect the private queue, the synthetic officer runs `node local/workspace/commercial/authority.mjs list` using their individually provisioned `RESERVE_REVIEW_CONNECTION`. To decide, pass the action, application ID, original evidence UUID and SHA-256 digest of the independent verification record. Reusing that evidence returns the recorded result. Different evidence under the same key is a conflict. Only loopback rehearsal connections are accepted.

## Ledger and release responsibility

The rehearsal starts with the accepted 60 migration versions. It verifies the eight Commercial source checksums from the adoption manifest at Website `13e5a90790a6997bb33ba5e95ac99b63d2582876`, materialises them at eight rehearsal-only version numbers and appends the Reserve candidate `20261212105105_reserve_commercial_pilot.sql`. The combined disposable inventory is 69 versions. Website PR #56 at `fc1372ab091e5f28064e72e61517de1d024d0145` adds provider-sandbox work and retains those canonical SQL sources. Website owns reservations, dependency order, role review, release adoption and forward repair. The original public-onboarding contract at `6678951395e3fec86b5eaf8103df342cbd1ee57d` remains the publication boundary.

The release policy table starts empty. Platform bootstrap creates one synthetic supplier, finance book, immutable pilot policy, two-place release setting, gateway verifier and OAuth client. It registers separate synthetic verifier, reviewer and consumer identities and their book duties. Each privileged fixture action runs before the measured customers register. The policy's finite test window exists solely to test expiry. Private review and consumption are business approvals with named principals and immutable evidence. Customer-specific operational setup belongs to the ordinary interfaces.

## Commercial authority during operation

Commercial owns eligibility. Reserve keeps current OAuth, membership, capability, named-seat and tenant checks. Permit issuance calls the canonical Commercial decision under READ COMMITTED. Each permit carries the current application generation and the upper bound of the qualified policy. A lifecycle or binding change fences the affected generation, rotates the v60 installation generation and retires outstanding permits in the same transaction. The SERIALIZABLE writer takes a shared lock on the application and rechecks the pilot, installation, seat and permit. The persisted consumption associates the writer's transaction with the tenant, actor, original key and expiry. A deferred appointment check rejects mutation outside that admitted transaction. A change that has already won the fence rejects an outstanding permit. A writer that has already won the fence completes before the change commits. The time bound is checked again by deferred constraints.

Reusing an original key retrieves the existing receipt through the existing current-permission checks. Customer-facing recovery preserves original keys through an uncertain response. The candidate keeps drafts, historical appointments, receipts and evidence. General historical browsing after discontinuation requires a separate access/retention policy. Application withdrawal closes reception while preserving the Commercial grant and billing history. Commercial suspension, resumption and terminal revocation are distinct decisions.

## Disposable preview and evidence

Use the two lanes in [the qualification workflow](../../../.github/workflows/m629.yml). Each creates a fresh shared Supabase project on loopback. The clean lane drives Chromium with the Website discovery candidate, the genuine Account register/sign-in/consent pages and one Reserve Worker. The upgrade lane first creates historical identities, memberships and an appointment and checks their digest and original receipt after migration. A private clone reuses the pinned Commercial order and journal cases to compare populated purchases, order lines and detached financial documents across the new migration. The acceptance runner calls the private officer console with three separate connections. The browser lane registers Customers and submits booking and lifecycle commands through authenticated Worker HTTP routes. It drops each initial booking response and retrieves the committed original receipt. Practice configuration and additional authority assertions exercise their existing authenticated RPC contracts. The upgrade lane checks actual timeout, expiry and transaction ordering in PostgreSQL. Check the run conclusion, individual assertions and screenshots before counting a completed journey.

For a local run use the pinned Website and Arcana checkouts from the workflow, run the installation preview with `--prepare-only`, then pass its empty stack path and the Commercial checkout to `local/workspace/commercial/stage.mjs`. Start only that disposable stack. Supply `RESERVE_ACCOUNT_CHECKOUT` and `RESERVE_COMMERCIAL_CHECKOUT` and use the workflow's pinned Playwright and Supabase JS packages. Run `node local/workspace/commercial/accept.mjs <stack> --browser` once on a clean database. It starts its own loopback Worker and Account preview and closes them on exit. For interactive review the customer progression is **Platforms → Explore Veni Reserve preview → Create my business → Account registration → Business setup → Create or recover business → Private workspace activation**. Production website links retain their existing destination.

## Decisions for Ian

| Subject | Decision needed before a commercial launch |
| --- | --- |
| Offer | Identify who may apply, which evidence verifies the organisation, who may approve and issue, and which businesses fit the capacity envelope. |
| Commercial terms | Approve pricing or pilot/trial duration, renewal, cancellation, taxes and any refunds with Commercial. Central Account/Commercial owns subscription management and paid-provider qualification. |
| Support | Assign the onboarding, mandate dispute, service interruption and billing contacts and publish approved response commitments. |
| Data and closure | Approve privacy responsibilities, employee access, export and retention periods, historical access, discontinuation and recovery. |
| Hosted release | Ian gives the final release decision after Website, Account, Commercial, Performance, infrastructure and recovery owners sign their respective gates. VVB supplies its own roster, occupancy dependencies and diary transition at customer onboarding. |

## Restricted hosted proposal

Start the existing 120-minute rehearsal with two fresh synthetic accounts. Use one protected shared deployment and the owner/reviewer/consumer journey before allowing either desk to open. Exercise the two desks sequentially. Count registration, review, setup, reads, retries and all operations against the existing aggregate budget. Stop and leave uncompleted steps pending if the budget or window runs out.

The combined limits are 20 bookings, 50 transitions, 70 verified receipts, 40 searches/reviews, six contact edits, six manager edits, 1,500 Worker requests and 12,000 upstream calls. Preserve the original latency, pool, egress, growth and sibling-probe stop conditions. Before hosted work obtain the exact Performance release pin, Account session decision, Commercial offer approval, Website ledger/repair ownership, R0 capacity and custody assignments for database recovery, deputy, Worker secrets and rollback. Keep the four-hour database RPO, eight-hour database RTO and 24-hour durable asset objectives. On withdrawal or failure pause admissions, reconcile original receipts, retain history and let Website own any forward repair. [M6.28 gate register and change window](../m6-28/release-gates.md)
