// Isolated migration-boundary rehearsal. Correctness suites also run on a clean final ledger.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import process from 'node:process';
import {sql, withdrawClient} from './fixture.mjs';
import {install, seed, configureHours} from '../published-catalogue/fixture.mjs';
import {upgrade} from '../published-catalogue/form-upgrade.mjs';
import {installFormReader, seedForm} from '../published-catalogue/form-fixture.mjs';
import {upgradeActors} from '../published-catalogue/commit-fixture.mjs';

const stack = process.argv[2];
assert.equal(sql('select max(version) from supabase_migrations.schema_migrations'),'20261123064233');
// Historical M3 shipped with a deny-all provisioning point. To populate pre-M4.3
// data, bind it to Website's actual registry using the exact accepted definition.
// The final migration still runs, in full, once at the end of the populated replay.
const candidate = readFileSync(join(stack,'pending','20261125035248_reserve_canonical_product_admission.sql'),'utf8');
const binding = candidate.match(/^create or replace function reserve_internal\.schedule_client_approved\(client uuid\)[\s\S]*?^\$\$;/m);
assert.ok(binding);
assert.equal(sql('select count(*) from reserve_internal.oauth_clients'),'0');
sql(binding[0]);
function run(file) {
  execFileSync(process.execPath,[file,stack],{stdio:'inherit'});
}
run('local/practitioner-schedules/operator-booking.mjs');
run('local/practitioner-schedules/appointments.mjs');
run('local/practitioner-schedules/lifecycle-upgrade.mjs');
install();
const business = await configureHours(await seed());
try {
  upgrade();
  installFormReader();
  await upgradeActors(business,seedForm(business));
} finally {
  withdrawClient(business.client);
}
run('local/workspace/context-upgrade.mjs');
assert.equal(sql('select max(version) from supabase_migrations.schema_migrations'),'20261124181708');
run('local/workspace/admission-acceptance.mjs');
