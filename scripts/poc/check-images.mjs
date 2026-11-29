import { writeFile } from 'node:fs/promises';
const images=[['rustfs/rustfs','1.0.7'],['axllent/mailpit','v1.27.10'],['library/postgres','17.6-bookworm']];
const records=[];
for(const [repo,tag] of images) {
  const tokenResponse=await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`);
  if(!tokenResponse.ok) throw new Error(`Registry token HTTP ${tokenResponse.status}`);
  const {token}=await tokenResponse.json();
  const r=await fetch(`https://registry-1.docker.io/v2/${repo}/manifests/${tag}`,{headers:{Authorization:`Bearer ${token}`,Accept:'application/vnd.oci.image.index.v1+json,application/vnd.docker.distribution.manifest.list.v2+json'}});
  if(!r.ok) throw new Error(`Registry manifest ${repo}:${tag} HTTP ${r.status}`);
  records.push({image:`${repo}:${tag}`,digest:r.headers.get('docker-content-digest'),verified_at:new Date().toISOString()});
}
console.log(JSON.stringify(records,null,2));
if(process.env.POC_EVIDENCE_DIR) await writeFile(`${process.env.POC_EVIDENCE_DIR}/verified-images.json`,JSON.stringify(records,null,2)+'\n');
