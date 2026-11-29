// Deliberately never attach response text, parsed errors, URL queries or IDs to
// an exception: they may contain credentials or signed capabilities.
const knownPaths=new Set([
  '/api/auth/session','/api/auth/logout','/api/collection/lots',
  '/api/collection/keep','/api/listings','/api/photos/presign',
  '/api/photos/reconcile','/api/photos/finalize',
]);
function diagnosticPath(path) {
  if(knownPaths.has(path)) return path;
  if(/^\/api\/listings\/[0-9a-f-]{36}(\/photos)?$/.test(path)) return path.endsWith('/photos')?'/api/listings/[id]/photos':'/api/listings/[id]';
  return '/api/unknown';
}
export function apiData(path,method,{status,text}) {
  const safeMethod=['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(method)?method:'UNKNOWN';
  const safeStatus=Number.isInteger(status)&&status>=100&&status<=599?status:'UNKNOWN';
  const failure=()=>new Error(`${safeMethod} ${diagnosticPath(path)}: HTTP ${safeStatus}`);
  let body;
  try {body=JSON.parse(text);} catch {throw failure();}
  if(status<200||status>=300||!body||typeof body!=='object'||Array.isArray(body)||body.ok!==true) throw failure();
  return body.data;
}
