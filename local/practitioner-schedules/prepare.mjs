// Build a fresh, unlinked CLI project from the pinned Website ledger, independent of onboarding.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const [website, stack, through] = process.argv.slice(2);
assert.ok(through === undefined || ['--through-m42','--workspace'].includes(through));
assert.ok(website && stack, 'Expected a Website checkout and a new disposable stack directory');
const ref = 'd48db87d43635b76f18154aef7becdfc1a75dfdf';
const git = (...args) => execFileSync('git', ['-C',website,...args], {encoding:'utf8'}).trimEnd();
const files = git('ls-tree','--name-only',ref+':supabase/migrations').split(/\r?\n/);
const baseline = files.filter(f => /^20261117\d+_reserve_shared_.*\.sql$/.test(f));
assert.equal(baseline.length,9);
mkdirSync(stack); // Refuse to reuse an existing project.
const migrations = join(stack,'supabase','migrations');
mkdirSync(migrations,{recursive:true});
const config = readFileSync('local/practitioner-schedules/config.toml','utf8');
writeFileSync(join(stack,'supabase','config.toml'),through === '--workspace'
  ? config.replace('reserve_m32_local','reserve_m61_local').replaceAll('5942','5632').replace('59431','5193')
  : config);
const versions = new Set();
function destination(name) {
  const version = name.split('_')[0];
  assert.match(version,/^\d{14}$/);
  assert.ok(!versions.has(version),'Duplicate migration version '+version);
  versions.add(version);
  return join(migrations,name);
}
for (const file of ['20260903_001_veni_account_foundation.sql','20260903071048_revoke_handle_new_user_rpc_access.sql',...baseline]) {
  const name = file.replace('20260903_001_', '20260903070000_');
  writeFileSync(destination(name),git('show',ref+':supabase/migrations/'+file)+'\n');
}
const directory = 'integration/veni-publishing/supabase/migrations';
const candidatesToReplay = ['_reserve_practitioner_schedules.sql','_reserve_dated_exceptions.sql','_reserve_effective_service_day.sql','_reserve_no_preference_day.sql','_reserve_extra_availability.sql','_reserve_booking_window.sql','_reserve_appointment_foundation.sql','_reserve_atomic_appointment_commit.sql'];
if (through !== '--through-m42') candidatesToReplay.push('_reserve_appointment_lifecycle.sql','_reserve_customer_booking_evidence.sql','_reserve_public_booking_actor.sql','_reserve_workspace_context.sql','_reserve_m2_product_admission.sql');
for (const suffix of candidatesToReplay) {
  const candidates = readdirSync(directory).filter(f => f.endsWith(suffix));
  assert.equal(candidates.length,1);
  copyFileSync(join(directory,candidates[0]),destination(candidates[0]));
}
