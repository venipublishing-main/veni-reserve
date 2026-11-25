// Materialize Website's accepted manifest, including the exact external Reserve blobs.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {copyFileSync, readFileSync, readdirSync, renameSync} from 'node:fs';
import {join, resolve} from 'node:path';
import process from 'node:process';

const [website, stack, mode = '--complete', arcana = '.tmp/arcana'] = process.argv.slice(2);
const modes = {'--complete':'upgrade','--through-m42':'upgrade','--upgrade':'upgrade','--workspace':'workspace','--disconnect':'disconnect'};
assert.ok(website && stack && Object.hasOwn(modes,mode), 'Expected Website checkout, new stack, replay mode and Arcana checkout');
const ref = '6678951395e3fec86b5eaf8103df342cbd1ee57d';
assert.equal(execFileSync('git',['-C', website,'rev-parse','HEAD'],{encoding:'utf8'}).trim(),ref);
const prepare = join(website,'scripts/prepare-reserve-admission.py');
execFileSync('python',[prepare,resolve(arcana),process.cwd(),resolve(stack),modes[mode]],{stdio:'inherit'});
if (mode !== '--disconnect') {
  const ledger = join(stack,'supabase/migrations');
  const external = readdirSync(ledger).filter(name=>/^2026112[1-4].*\.sql$/.test(name)).sort();
  assert.equal(external.length,12);
  const local = 'integration/veni-publishing/supabase/migrations';
  for (const name of external) {
    // Git for Windows may check out CRLF. SQL content must otherwise agree.
    const content = path=>readFileSync(path,'utf8').replaceAll('\r\n','\n');
    assert.equal(content(join(local,name)),content(join(ledger,name)),name);
  }
  assert.equal(readFileSync(join(stack,'expected-versions'),'utf8').trim().split(/\r?\n/).length,30);
  if (mode === '--through-m42') {
    for (const name of external.slice(8)) renameSync(join(ledger,name),join(stack,'pending',name));
  } else if (mode === '--complete') {
    const candidate='20261125035248_reserve_canonical_product_admission.sql';
    copyFileSync(join(stack,'pending',candidate),join(ledger,candidate));
  }
}
