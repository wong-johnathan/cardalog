import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const hash=value=>createHash('sha256').update(value).digest('hex');
const source=process.argv[2];
if(!/^[a-f0-9]{40}$/.test(source??''))throw new Error('EXACT_VERIFIED_SOURCE_REQUIRED');
const base='5e1dfea156fdc090d242879505d3beb2f08e5b95';
const upstream='3d25769bfc1d65d0c28d17aa7faf1cf18e5151dc';
for(const sha of [source,base,upstream,'c8d4356c0fec63e8aefbe8f1533a47fee163d897','d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27'])git('merge-base','--is-ancestor',sha,'HEAD');
git('diff','--exit-code',upstream,'HEAD','--','prisma','src/server/lifecycle/projection.ts','app','src/contracts','scripts','package.json','pnpm-lock.yaml');
git('diff','--exit-code',source,'HEAD','--','prisma','src','app','tests','scripts','package.json','pnpm-lock.yaml');
const allowed=['src/server/lifecycle/envelope.ts','src/server/lifecycle/retention.ts','tests/unit/b8-retention-plaintext.test.ts'];
const changed=git('diff','--name-only',base,source,'--','src','tests').split('\n').sort();
if(JSON.stringify(changed)!==JSON.stringify([...allowed].sort()))throw new Error('SOURCE_SCOPE_DRIFT');
const migrations=readdirSync('prisma/migrations').filter(n=>/^\d{12}_/.test(n)).sort();
if(migrations.length!==25)throw new Error('MIGRATION_COUNT_DRIFT');
for(const name of migrations.slice(0,24)) {
 const path=`prisma/migrations/${name}/migration.sql`;
 if(!readFileSync(path).equals(execFileSync('git',['show','e641c05d710b73c448e0cc6ef5aeb659a8874009:'+path])))throw new Error('HISTORICAL_DRIFT '+path);
}
const expected={
 'prisma/migrations/202610290025_deletion_compaction/migration.sql':'710eb814a55e153df202416caf40ffbd7a7d1b5938138e85c102d4ebda1adad0',
 'prisma/function-body-contract-025.json':'83d6a49ee7623f5e37a9d711d21514be5a1d1addf54a5d504b7500510e43de44',
 'prisma/protected-objects-025.json':'d9798fd1137b233fbf3ee80d65df1ea2ba22f7ff1cc637b63dfaa4192322c9b1',
 'tests/lifecycle/key-deadline-checkpoint.mjs':'f14c1662f02c714dcd4873e1de086d325e994abb9a63b6bc9912a3e59d2f4c12',
 'docs/b8/evidence/archive/deletion-cutoff-boundary.test.ts.txt':'ac04b8e58159318bbdb198a18443e7f84ab7d61b0a0b0b5a4982cff3bc7985c5',
 '/opt/data/cardalog-team/workspace/b8/G02_KEY_ACCESS_CUTOFF_ADDENDUM.md':'33cc0d6f0b194e1960436c3cf2ea858636e9220510706a1169966d3b4289b3e4',
};
for(const [path,digest] of Object.entries(expected))if(hash(readFileSync(path))!==digest)throw new Error('HASH_DRIFT '+path);
const plain=path=>readFileSync(path,'utf8').replace(/\x1b\[[0-9;]*m/g,'');
function counts(path,files,tests) {
 const text=plain(path);
 if(!text.includes(`Test Files  ${files} passed`) || !new RegExp(`Tests +${tests} passed`).test(text) || /\b[1-9]\d* (?:failed|skipped)\b/.test(text) || !text.includes('foreign_work_seen=false'))throw new Error('GATE_COUNTS_OR_QUIET_WINDOW '+path);
 return {path,files,passed:tests,failed:0,skipped:0,sha256:hash(readFileSync(path))};
}
const focusedUnit=counts('docs/b8/evidence/retention-r7-unit-final.log',4,52);
const pg=counts('docs/b8/evidence/retention-r7-candidate-pg.log',46,273);
const unit=counts('docs/b8/evidence/retention-r7-candidate-gates.log',46,376);
const gates=plain(unit.path);
if((gates.match(/RESULT exit=0/g)||[]).length!==8 || !gates.includes('UNSAFE CANDIDATE CONFIRMED') || !gates.includes('skipped 0'))throw new Error('STATIC_OR_NEGATIVE_GATE');
const red=plain('docs/b8/evidence/retention-r7-unit-red.log');
if(!red.includes('17 failed') || !red.includes('SYNTHETIC_PRIVATE_WIPE_PAYLOAD') || !red.includes('detached or out-of-bounds ArrayBuffer'))throw new Error('MISSING_RED_EVIDENCE');
console.log(JSON.stringify({head:git('rev-parse','HEAD'),verified_source:source,rejected_base:base,upstream,changed_source:changed,historical_byte_identical:24,migration_count:25,shared_upstream_equal:true,verified_source_equal:true,hashes:expected,focused_unit:focusedUnit,postgres:pg,unit,child_gates_exit0:8,status:'DEVELOPER_SOFTWARE_CANDIDATE_ONLY; INDEPENDENT_REVIEW_REQUIRED; INTEGRATION_HOLD_AND_KEY_AUTHORITY_X01_RELEASE_BLOCKED'},null,2));
