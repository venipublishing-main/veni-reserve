# Independent M6.31 walkthrough for Ian

**Unperformed.** Use one isolated Windows development machine and the exact draft PR revision under review. Use disposable synthetic details only. Record any point where help is needed. A browser script, a facilitator using an API or a database repair cannot sign this record.

## Start a fresh preview

Use PowerShell 7.4+, Git for Windows with OpenSSL, Python 3 on PATH as python, Node 24 with Corepack, Microsoft Edge and a responsive local Docker Desktop Linux engine on a private machine. Use an isolated checkout with full Reserve history and no secrets or existing `.dev.vars`. Allow local ports 62920–62922 and 62931–62932. Internet access is needed for the pinned public Git sources, packages and Docker images. Use no hosted Supabase credentials. From the repository root run the following in individual shells.

```powershell
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Preflight
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Start
```

Preflight checks local prerequisites. Start checks out the same Website, preview and Commercial pins as CI into ignored directories and verifies the ledger before starting a fresh local project. Stop if Docker cannot respond, the project already exists, the pins differ or a port is busy. Do not reset Docker or reuse another project. Browser launch can take several minutes.

At the startup prompts have each of the three independent officers enter a different one-use synthetic passphrase privately. Keep this console open. The machine is a trusted disposable test fixture. It is unsuitable for real user credentials, private cases or production custody. The owner uses the front Edge window. The other two isolated contexts belong to the reception employees. Leave the first terminal prompt open until the owner reaches the verification form. Type `interrupt` then Enter to drop one saved submission response, or just Enter to skip that fault.

## Independent officers

Use a new terminal at the same repository root for each action. Each person uses their own passphrase. Each invocation makes one decision. Prepare a separate synthetic text file recording the independent basis of each decision. Supply its absolute path without quotation marks, a meaningful reason or case reference, then confirm the displayed action. Record decision and receipt identifiers. Never copy passphrases, customer contacts, cookies, invitation codes or personal evidence into the report.

```powershell
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Verify
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Review
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Consume
```

1. Match the business and applicant. The verifier selects its application number and enters `verify`. The reviewer separately chooses `approve`. The consumer checks approval and chooses `consume`. No owner approves their own application.
2. For a consumed grant the reviewer runs Review again and chooses **M**, even when no applications appear. Match the business, exact grant and displayed revision, select its number and choose **suspend**, **resume** or **revoke** as directed below. Terminal revocation cannot be undone.
3. For an interrupted reply, the same person logs in again, chooses **R** and supplies the saved JSON decision path printed before confirmation. Keep the original file unchanged. Require the original receipt on repeat. An old file lacking grant and revision can only retrieve an existing receipt. If no receipt exists, return to M and review the current grant from scratch. After replacement, verify replay of the former grant's committed decision leaves its successor unchanged.

## Independent record

Reviewer __________  Date / time / zone __________  Commit __________  Browser and machine __________

For each row record PASS, FAIL or UNTESTED with sanitized evidence references, elapsed time and help required. Record every technical intervention, including failed attempts. Use a separate note for each defect.

| Step | Check | Result and evidence |
| --- | --- | --- |
| 1 | Open Explore Veni Reserve preview and Try Playground. Return and create a synthetic Account, sign in, consent, choose Business setup and Create or recover business. | |
| 2 | Request activation of a synthetic organisation. Recover a dropped reply by refreshing and returning to the same business. Inspect verification, approval and consumption separately. | |
| 3 | Withdraw before activation. Suspend the consumed grant through **M**. Verify the owner cannot proceed. Resume through **M**, recover the officer receipt through **R**, then Resume approved setup. Verify no new application or trial clock. | |
| 4 | Activate once. Save display name and operating timezone in Settings. Check the dated cancellation deadline with zone and offset in Business overview. | |
| 5 | Create one active location, a named practitioner and a two-hour service. Link service to location, Staff to location and Staff to service. Load practice settings. Set a working week, notice, booking horizon and occupancy requirements. Allow the full service and buffers. Keep publication off. | |
| 6 | Both employees register separately. Invite each as Reception through practice team. Each accepts their own code through Join a practice. Refresh Business overview, select both employees and open staff-only reception. | |
| 7 | Register a synthetic customer in New appointment. Book and move one appointment, check in, start and complete it. Verify the original receipt after reload. Cancel another appointment. Check Today and Calendar. | |
| 8 | Select the customer, service, location and practitioner. Expand Repeat weekly. Choose Mondays 13:00–15:00 in the business timezone with a two-hour service and room for buffers. Include the first and last Monday, for example 4 through 18 January 2027 if in horizon. Include one blocked day. Verify conflicts before checking the partial-save acknowledgement. Book at most eight visits. | |
| 9 | Reload during dispatch. From Today choose Check saved results in the same browser. Match the full operation reference, authorised customer, service, practitioner, location and times. Check saved links first. Acknowledge before continuing. Check an individual exception, a future move and remaining cancellation. Verify the completed visit is unchanged. | |
| 10 | Withdraw, verify new bookings stop, request a reception place and reopen with both employees. Confirm one grant, unchanged deadline and no new approval. Leave an existing future appointment for the next withdrawal. | |
| 11 | Withdraw again, revoke through **M**, recover the receipt, request independent replacement review, approve and consume independently. Verify the original deadline, capacity check and retained appointment. | |
| 12 | Close the interactive preview. Run the separate bounded expiry qualification below. Record its machine result separately from human observations. | |

Independent verdict __________  Intervention log __________  Defects and follow-up __________  Signature __________

## Recovery checks for reception

Record the full operation reference from preview privately. After a reload or a fresh sign-in as the same employee in the same practice, use **Today → Recover a series by reference → Find operation → Check saved results** if the browser index is lost. Without either the reference or the index there is no supported search by customer. Never start a duplicate while the outcome is uncertain.

* Compare two interrupted plans for different synthetic customers on the same dates before the first saved link. Check the visit numbers and business times again before acting.
* Interrupt a three-visit run after one success. If another employee takes the next slot or the review expires, check saved results. To finish without the outstanding changes, explicitly confirm **Stop remainder**. Recheck in a second tab. Any saved appointments must remain, including a transaction that won a race with stop. If unavailable or unconfirmed, restore access and check again. Do not assume cancellation.
* Only after completing or stopping creation, review a future move with original and proposed times. Move two visits onto one day at different times individually, then preview a common free time for both. Check the collision before acknowledging. Review remaining cancellation separately.

## Shutdown, recovery and expiry

Finish the terminal prompts with Enter. Normal exit closes the browser and stops this disposable stack without a backup. A crash during a decision requires original-file replay **while the same stack is alive**. A fresh stack has no previous receipts. If the launcher was killed and the preview marker remains, first check the project belongs to this run, then use the following shutdown command. It intentionally discards this preview database.

```powershell
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Stop
```

If an interrupted process left a local Worker or `.dev.vars`, verify ownership before closing only that test process and disposing of only its synthetic file. Preserve unrelated files and volumes. After an interrupted checkout move the affected ignored source folder aside and retry. Keep sanitized decision references outside the preview, then securely dispose of the disposable checkout. No per-business SQL is a walkthrough step.

For automated Edge qualification use `pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Browser` on a fresh stack. Capture the run log, synthetic screenshots and evidence JSON separately before the next exercise. This does not complete the human record.

For the separate automated expiry run use a fresh stack after shutdown. This fixture uses a five-minute Commercial policy and an actual elapsed deadline. It does not change the Windows clock or accelerate the interactive trial.

```powershell
pwsh -NoProfile -File local/workspace/commercial/preview.ps1 Expiry
```
