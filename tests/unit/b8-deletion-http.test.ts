import { expect, test, vi } from 'vitest';
import { handleDeletionRequest } from '../../src/server/lifecycle/http';
vi.mock('server-only',()=>({}));
const headers={'content-type':'application/json',origin:'https://example.test',host:'example.test',cookie:'cardalog_csrf=opaque', 'x-csrf-token':'opaque'};
test('deletion HTTP validates origin/CSRF and never accepts caller-selected subjects or deadlines',async()=>{
 const requestDeletion=vi.fn(async()=>{});const deps={resolve:async()=>({requestDeletion})};
 for(const body of [{subject_id:'caller'},{purge_at:'later'},{confirm:true}]) {
  const r=await handleDeletionRequest(new Request('https://example.test/api/account/deletion',{method:'POST',headers,body:JSON.stringify(body)}),deps);expect(r.status).toBe(422);
 }
 const bad=await handleDeletionRequest(new Request('https://example.test/api/account/deletion',{method:'POST',headers:{...headers,origin:'https://foreign.test'},body:'{}'}),deps);expect(bad.status).toBe(403);expect(requestDeletion).not.toHaveBeenCalled();
 const good=await handleDeletionRequest(new Request('https://example.test/api/account/deletion',{method:'POST',headers,body:'{}'}),deps);expect(good.status).toBe(202);expect(await good.json()).toEqual({ok:true,data:{state:'REQUESTED'}});expect(good.headers.get('cache-control')).toBe('private, no-store');expect(requestDeletion).toHaveBeenCalledOnce();
});
test('deletion HTTP unauthenticated and unavailable paths do not invent completion',async()=>{
 const req=()=>new Request('https://example.test/api/account/deletion',{method:'POST',headers,body:'{}'});
 expect((await handleDeletionRequest(req(),{resolve:async()=>null})).status).toBe(401);
 expect((await handleDeletionRequest(req(),{resolve:async()=>({async requestDeletion(){throw new Error('private internal body');}})})).status).toBe(503);
});
