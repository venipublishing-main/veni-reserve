// Guarded populated upgrade rehearsal. fixture.sql always targets the disposable Docker project.
import assert from 'node:assert/strict';
import console from 'node:console';
import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import { sql } from './fixture.mjs';

const tables = ['appointments','appointment_history','operator_booking_requests','booking_participants','appointment_outbox','availability_exception_revisions'];
function snapshot() {
  return tables.map(table => {
    const result = sql(`select count(*) || ':' || md5(string_agg(to_jsonb(t)::text,E'\\n' order by to_jsonb(t)::text))
      from reserve_internal.${table} t`);
    assert.match(result,/^[1-9]\d*:[0-9a-f]{32}$/);
    return result;
  });
}
const before = snapshot();
const directory = 'integration/veni-publishing/supabase/migrations';
const files = readdirSync(directory).filter(file => file.endsWith('_reserve_appointment_lifecycle.sql'));
assert.equal(files.length,1);
const stack = process.argv[2];
copyFileSync(join(directory,files[0]),join(stack,'supabase/migrations',files[0]));
execFileSync(process.execPath,['node_modules/supabase/dist/supabase.js','migration','up','--local','--workdir',stack],{stdio:'inherit'});
assert.deepEqual(snapshot(),before);
console.log('Populated M4.2 upgrade preserved rows and contents:',Object.fromEntries(tables.map((t,i)=>[t,Number(before[i].split(':')[0])])));
