import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
const base='d474e266d6a90bb9bf1bfe798b63bf2d4dc48b27';
const hash=b=>createHash('sha256').update(b).digest('hex');
const git=(...args)=>execFileSync('git',args,{encoding:'utf8'}).trim();
const files=['prisma/migrations/202610290025_deletion_compaction/migration.sql','prisma/function-body-contract-025.json','prisma/protected-objects-025.json'];
const oldBody=JSON.parse(git('show',base+':'+files[1]));const body=JSON.parse(readFileSync(files[1],'utf8'));
const migrations=readdirSync('prisma/migrations').filter(n=>/^\d{12}_/.test(n)).sort();
const historical=migrations.slice(0,24).map(n=>`prisma/migrations/${n}/migration.sql`);
for(const path of historical)if(!readFileSync(path).equals(execFileSync('git',['show',base+':'+path])))throw new Error('HISTORICAL_DRIFT '+path);
if(migrations.length!==25||new Set(migrations.map(n=>n.slice(8,12))).size!==25)throw new Error('MIGRATION_NUMBER_DRIFT');
const result={candidate:git('rev-parse','HEAD'),base,changed_files:git('diff','--name-only',base,'HEAD').split('\n'),historical_byte_identical:historical.length,migration_count:migrations.length,
 hashes:Object.fromEntries(files.map(p=>[p,{old:hash(execFileSync('git',['show',base+':'+p])),new:hash(readFileSync(p))}])),
 body_changed:Object.keys(body).filter(k=>k in oldBody&&JSON.stringify(body[k])!==JSON.stringify(oldBody[k])),body_added:Object.keys(body).filter(k=>!(k in oldBody)),body_removed:Object.keys(oldBody).filter(k=>!(k in body))};
if(result.body_removed.length||result.body_added.length||JSON.stringify(result.body_changed)!==JSON.stringify(['app.retention_read_v1(uuid,uuid,uuid)']))throw new Error('UNEXPECTED_FUNCTION_CHANGE');
console.log(JSON.stringify(result,null,2));
