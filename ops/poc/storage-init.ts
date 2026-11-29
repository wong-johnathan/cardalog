import { createHash } from 'node:crypto';
import { presignBucketOperation } from '../../src/server/photos/s3';
const cfg={endpoint:process.env.OBJECT_STORAGE_ENDPOINT!,bucket:process.env.OBJECT_STORAGE_BUCKET!,region:'us-east-1',accessKeyId:process.env.OBJECT_STORAGE_ACCESS_KEY_ID!,secretAccessKey:process.env.OBJECT_STORAGE_SECRET_ACCESS_KEY!};
const origin=new URL(process.env.CARDALOG_TRUSTED_ORIGIN!).origin;
if(!cfg.endpoint||!cfg.bucket||!cfg.accessKeyId||!cfg.secretAccessKey) throw new Error('STORAGE_CONFIG_REQUIRED');
const xmlEscape=(s:string)=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
// Storage boot may lag container start: bounded retry, never continue on error.
let ready=false;
for(let attempt=0;attempt<30;attempt++) {
  try {
    const response=await fetch(presignBucketOperation(cfg,'PUT'),{method:'PUT',signal:AbortSignal.timeout(3000)});
    if(response.ok || (response.status===409 && (await response.text()).includes('BucketAlreadyOwnedByYou'))) {ready=true;break;}
  } catch { /* bounded startup only */ }
  await new Promise(resolve=>setTimeout(resolve,1000));
}
if(!ready) throw new Error('PRIVATE_BUCKET_INIT_FAILED');
const body=`<CORSConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><CORSRule><AllowedOrigin>${xmlEscape(origin)}</AllowedOrigin><AllowedMethod>PUT</AllowedMethod><AllowedMethod>GET</AllowedMethod><AllowedMethod>HEAD</AllowedMethod><AllowedHeader>content-type</AllowedHeader><ExposeHeader>ETag</ExposeHeader><MaxAgeSeconds>600</MaxAgeSeconds></CORSRule></CORSConfiguration>`;
const cors=await fetch(presignBucketOperation(cfg,'PUT','cors'),{method:'PUT',headers:{'Content-Type':'application/xml','Content-MD5':createHash('md5').update(body).digest('base64')},body,signal:AbortSignal.timeout(5000)});
if(!cors.ok) throw new Error(`PRIVATE_BUCKET_CORS_FAILED_${cors.status}`);
console.log('Private PoC bucket initialized; exact-origin CORS; no anonymous policy');
