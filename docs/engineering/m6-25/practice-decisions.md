# VVB manager decision sheet

Complete this sheet with the practice manager and deputy. Supply counts, roles and operating rules only. Use the existing clinical or booking system for patient-identifying information.

| Mandatory before selecting a live service | Practice decision |
| --- | --- |
| Practitioners, desks and location | Confirm active practitioner count, named roster, opening hours, time zone, who operates each desk and who covers leave. Identify the one proposed site. |
| Each proposed service | Record clinical duration, setup and cleanup buffers, qualified practitioners, booking window and which visits staff may create, move or cancel. |
| Mandatory capacity | Identify each required room and piece of shared equipment. Record how its availability is known and atomically reserved, or identify a strictly disjoint inventory with a single writer. Omit services with unresolved dependencies. |
| External diaries and Setmore | Identify all concurrent calendars, current system of record, any continuing writers and who reconciles changes during transition. Confirm actual exports before designing a migration. |
| Demand and existing appointments | Supply aggregate normal and peak hourly bookings, maximum simultaneous operators and counts of future visits, occupied slots and outstanding callbacks. |
| Questions and communications | Approve required questions, consent wording, revision authority, contact channels and fallback contact procedure. |
| Downtime | Name the manager and deputy. Approve the manual diary, single writer, caller identity verification, original-key recovery and reconciliation before reopening. |

All rows above require a decision before service selection. The provisional rehearsal assumes one site, up to five active practitioners, two approved desk memberships, named selection and staff-only booking. The real VVB roster, demand and room dependencies require confirmation.

## Windows inspection

In the Reserve checkout with Docker Desktop running, install the pinned package dependencies and the local browser tools from the [M6.24 operating guide](../m6-24/transition-and-recovery.md). From PowerShell run the following with your pinned Arcana and Website checkout paths.

```powershell
$arcana = Read-Host 'Path to your Arcana checkout at ae1c4929'
node local/workspace/preview-practice.mjs E:/Dev/veni-website-reserve-admission $arcana --performance
```

The launcher uses disposable synthetic data and opens the prepared local workspaces in Edge. Use ports 57020–57022, 57031 and 57032. The optional Windows transport diagnostic uses `$env:RESERVE_TEST_WINDOWS_LOOPBACK='secondary'` before launching and the same registered callbacks. The practice manager should inspect registration, correction, named booking, affected visits, cancellation and recovery. Record the human reviewer, date and any failure separately from automated Edge results.
