import assert from "node:assert/strict";
import console from "node:console";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
const markers = [
  "reserve_sample_catalogue",
  "reserve_sample_day_transport",
  "reserve_sample.available_day",
  "day-reader-key",
  "commit-transport-key",
  "reserve_sample_commit_transport",
  "reserve_sample.commit_booking",
  "reserve_recovery",
  "reserve_repeat",
  "repeat-booking-v1",
  "reserve_proposal",
  "reserve_sample.form_context",
  "new_unverified_customer",
  "Alder Clay Studio",
  "catalogue-publishable-key",
  "reserve.local_catalogue_fixture",
];
function scan(dir) {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) count += scan(path);
    else if (entry.isFile()) {
      const bytes = readFileSync(path);
      for (const marker of markers)
        assert(
          !bytes.includes(marker),
          "Synthetic catalogue marker in " + path,
        );
      count++;
    }
  }
  return count;
}
for (const dir of ["build/client", "build/server"]) {
  const files = scan(dir);
  assert(files > 0);
  console.log("PASS fixture markers absent from", files, "files under", dir);
}
