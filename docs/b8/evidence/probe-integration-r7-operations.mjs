import {spawnSync} from 'node:child_process';
import {writeFileSync,existsSync} from 'node:fs';
const probes=[['node',['--version']],['docker',['version','--format','{{.Server.Version}}']],['/opt/data/home/.local/bin/docker-compose',['--file','compose.yaml','config','--quiet']]];
const results=probes.map(([command,args])=>{const r=spawnSync(command,args,{encoding:'utf8'});return {command,args,exit:r.status,error:r.error?.code,stdout:r.stdout,stderr:r.stderr};});
const report={probes:results,worker_entry:'src/worker/index.ts is an unchanged no-op stub, not daemon/SLA evidence',standalone_emitted:existsSync('.next/standalone/server.js'),image:'BLOCKED/NOT TESTED: no reachable Docker daemon; no install/start attempted',ci:'Partial local equivalent only; probe:db/browser/load/frozen install/image/remote exact-head CI NOT TESTED'};
writeFileSync('docs/b8/evidence/integration-r7-operations.json',JSON.stringify(report,null,2)+'\n');
console.log(JSON.stringify(report,null,2));
