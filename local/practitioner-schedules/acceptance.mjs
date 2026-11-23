// Each suite owns the fixture client/clock until its finally block restores the baseline.
import { execFileSync } from 'node:child_process';
import process from 'node:process';
const [stack] = process.argv.slice(2);
if (!stack) throw Error('Pass the disposable stack directory');
for (const suite of ['accept','exceptions','service-day','no-preference','extra-availability','booking-window','revalidation']) {
  execFileSync(process.execPath,['local/practitioner-schedules/'+suite+'.mjs',stack],{stdio:'inherit'});
}
execFileSync(process.execPath,['node_modules/vitest/vitest.mjs','run','tests/dated-availability.test.ts',
  'tests/extra-availability.test.ts','tests/no-preference.test.ts','tests/occupancy.test.ts',
  'tests/location-constraints.test.ts'],{stdio:'inherit'});
