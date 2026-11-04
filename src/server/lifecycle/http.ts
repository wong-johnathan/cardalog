import 'server-only';
import { z, ZodError } from 'zod';
import { CSRF_HEADER_NAME, csrfTokenValid, readCsrfToken } from '../auth/csrf';
export type DeletionHttpDependencies={resolve(request:Request):Promise<{requestDeletion():Promise<void>}|null>};
// No request-supplied identity, lease, phase, timestamp or authority token.
const requestSchema=z.strictObject({});
export async function handleDeletionRequest(request:Request,deps:DeletionHttpDependencies):Promise<Response> {
 const reply=(status:number,body:unknown)=>Response.json(body,{status,headers:{'Cache-Control':'private, no-store','X-Robots-Tag':'noindex, nofollow','X-Content-Type-Options':'nosniff',Vary:'Cookie'}});
 const fail=(status:number,code:string)=>reply(status,{ok:false,error:{code}});
 try {
  if(request.method!=='POST') return fail(405,'METHOD_NOT_ALLOWED');
  const url=new URL(request.url),host=request.headers.get('host');
  if(host!==null && (!host || /[\s\\/?#@,]/.test(host))) return fail(403,'FORBIDDEN');
  const origin=host===null?url.origin:new URL(`${url.protocol}//${host}`).origin;
  if(request.headers.get('origin')!==origin || request.headers.get('sec-fetch-site')==='cross-site' || !csrfTokenValid(readCsrfToken(request.headers.get('cookie')),request.headers.get(CSRF_HEADER_NAME))) return fail(403,'FORBIDDEN');
  const service=await deps.resolve(request);if(!service) return fail(401,'UNAUTHENTICATED');
  if(request.headers.get('content-type')?.split(';')[0]?.trim()!=='application/json') return fail(422,'VALIDATION');
  requestSchema.parse(await request.json().catch(()=>null));
  await service.requestDeletion();
  return reply(202,{ok:true,data:{state:'REQUESTED'}});
 } catch(error) {return error instanceof ZodError?fail(422,'VALIDATION'):fail(503,'UNAVAILABLE');}
}
