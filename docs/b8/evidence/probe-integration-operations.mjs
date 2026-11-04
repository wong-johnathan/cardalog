import {spawnSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
const probes=[['docker',['version','--format','{{.Server.Version}}']],['/opt/data/home/.local/bin/docker-compose',['--file','compose.yaml','config','--quiet']]];
const results=probes.map(([command,args])=>{const r=spawnSync(command,args,{encoding:'utf8'});return {command,args,exit:r.status,error:r.error?.code,stdout:r.stdout,stderr:r.stderr};});
writeFileSync('docs/b8/evidence/integration-operations.json',JSON.stringify(results,null,2)+'\n');
console.log(JSON.stringify(results,null,2));
