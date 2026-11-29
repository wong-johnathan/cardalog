import { spawn } from 'node:child_process';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const dir = process.env.POC_EVIDENCE_DIR;
if (!dir) throw new Error('POC_EVIDENCE_DIR required');
await mkdir(dir, { recursive: true });
const [label, command, ...args] = process.argv.slice(2);
if (!/^[a-z0-9-]+$/.test(label ?? '') || !command) throw new Error('label command required');
async function snapshot() {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z']).toString().split('\0').filter(Boolean);
  const hashes = {};
  for (const path of [...new Set(files)].sort()) {
    if (path.startsWith('.env') && path !== '.env.example') continue;
    try { hashes[path] = createHash('sha256').update(await readFile(path)).digest('hex'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  return hashes;
}
const record = { command: [command, ...args], start: new Date().toISOString(), head: execFileSync('git',['rev-parse','HEAD']).toString().trim(), before: await snapshot() };
// Preserve preflight even if an outer tool/runtime later terminates the run.
await writeFile(`${dir}/${label}.json`, JSON.stringify({...record,state:'RUNNING'},null,2)+'\n');
let output = '';
const child = spawn(command, args, { env: process.env, stdio: ['ignore','pipe','pipe'] });
for (const stream of [child.stdout, child.stderr]) stream.on('data', b => { output += b.toString(); process.stdout.write(b); });
const code = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code, signal) => resolve(code ?? (signal ? 128 : 1))); });
Object.assign(record, { end: new Date().toISOString(), exit: code, after: await snapshot() });
await writeFile(`${dir}/${label}.log`, output);
await writeFile(`${dir}/${label}.json`, JSON.stringify(record,null,2)+'\n');
process.exit(code);
