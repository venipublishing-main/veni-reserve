# Practitioner colours in the authenticated workspace

The signed-in Worker uses the existing Staff list/save RPCs and the existing Today and Calendar page RPCs. Version 72 is a Reserve mirror candidate after `20261217060200`. Website owns canonical adoption and any forward repair. Leave the standalone ledger and versions 1–71 intact.

## Data and authority

* One nullable `reserve_internal.staff_members.practitioner_colour` holds an uppercase six-digit hex token. Existing rows need no backfill. The Staff save requires the same tenant access, Staff capabilities and expected revision. It advances the Staff revision and records the usual Staff event. Omit to retain, send JSON null to reset. No appointment revision or receipt is rewritten.
* The Worker requests `X-Reserve-Staff-Colour: 1` for Staff list and save, preserving the original exact response shape for older clients. The header selects a representation only for Staff managers. It grants no authority. Staff management is exposed in the signed-in Staff editor. The standalone editor retains the old form.
* The page query resolves a current colour with a left join by tenant and Staff ID after applying permissions, filters, order and the 25-row limit. Existing Staff RLS exposes active rows to the agenda reader. Hidden or missing rows and null choices use the palette indexed by the final UUID byte, with teal for a missing identity. Visible historical names remain appointment snapshots. The current appointment schema requires a Staff ID. Calendar keeps its existing ID validation. Today receives only a display token alongside the existing label.
* The guarded function changes abort if an expected fragment is absent or ambiguous. No new RPC, browser credential, public catalogue field, role assignment, broad directory read or policy change. Two private column grants cover the existing executors. The migration transaction restores temporary function-owner access.
* Roll out the database before enabling the new editor. For application rollback the previous Worker omits the token and continues to receive its legacy Staff shape. Retain stored choices. Rehearse any database repair through Website.

## Disposable rehearsal

Use the pinned Account, Arcana and Commercial revisions from the commercial qualification workflow. Use a fresh guarded loopback project for each path and the same browser dependencies and environment as the existing commercial browser journey. Keep screenshots, logs and credentials out of Git.

1. Materialize the first 60 versions with `local/workspace/installation/preview.mjs` and `--prepare-only`. The Windows commercial preview project and the CI project are supported.
2. For a clean database, run `node local/workspace/commercial/stage.mjs STACK COMMERCIAL --release-candidate --practitioner-colours` before local Supabase start.
3. For an upgrade, start at 60, run `node local/workspace/commercial-populated.mjs STACK COMMERCIAL --activation-upgrade --release-candidate --practitioner-colours`, then `node local/workspace/commercial/history.mjs STACK before`. Stage as above, apply with `supabase migration up --local --workdir STACK` and run `node local/workspace/commercial/history.mjs STACK after --release-candidate`.
4. On the fresh v72 stack run `node local/workspace/commercial/accept.mjs STACK --release-candidate --practitioner-colours`. This separate lane uses the two approved synthetic practices, genuine provider sessions and existing operator dispatch. It opens its own automated browser. The booking evaluation clock is temporarily fixed at 07:00 Johannesburg for same-day bookings. Session and Commercial clocks remain live. Twenty-six bookings through operator dispatch give tied starts across a real page boundary. No human acceptance is recorded.
5. Inspect the original `.tmp/colour-*.png` files privately. Before images use test-only purple and teal. Compare with Zola in rose and Amina in blue. White and black exercise contrast, and amber identifies the second business in the API checks. Automatic choices vary by generated Staff ID. The commercial regression and human walkthrough retain the existing unflagged ledger.

## Deferred diary work

For full-result sorting, define an authorised server order, unique tie-break and scope-bound cursor before offering sort controls. Keep today's chronological pagination. Evaluate denser timetable detail, continuation labels and keyboard navigation separately across narrow screens and daylight-saving transitions. Month and zoom remain outside this change.
