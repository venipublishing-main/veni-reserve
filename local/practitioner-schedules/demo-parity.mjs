import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import console from 'node:console';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const baseline = '02e5c75cc4cc439b59a0fad797cf1258a1eb3242';
const dir = await mkdtemp(join(tmpdir(),'reserve-demo-parity-'));
async function load(label) {
  for (const [file,name] of [['app/features/booking/availability.ts','availability'],['app/features/demo/booking.ts','demo']]) {
    const source = label === 'historical' ? execFileSync('git',['show',baseline+':'+file],{encoding:'utf8'}) : await readFile(file,'utf8');
    const js = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
    await writeFile(join(dir,label+'-'+name+'.mjs'),js.replace('"../booking/availability"','"./'+label+'-availability.mjs"'));
  }
  return import(pathToFileURL(join(dir,label+'-demo.mjs')).href);
}
try {
  const [base,head]=await Promise.all([load('historical'),load('current')]);
  let count=0;
  for (let d=1;d<=30;d++) for (const service of base.DEMO_SERVICES) for (const staffId of ['any','p1','p2','p3']) {
    const date='2026-11-'+String(d).padStart(2,'0');
    for (const now of [new Date('2026-10-31T00:00Z'),new Date(date+'T09:00Z')]) {
      const args={date,service,staffId,now};
      assert.deepEqual(head.demoAvailableSlots(args),base.demoAvailableSlots(args)); count++;
    }
  }
  assert.equal(count,720);
  console.log('PASS 720 ordered demo slot lists and practitioner assignments');
} finally {
  await rm(dir,{recursive:true,force:true});
}
