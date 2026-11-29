import { afterEach, expect, it, vi } from 'vitest';
vi.mock('server-only', () => ({}));
import { mailToken } from '../../../scripts/poc/mail-token.mjs';
import { AuthService } from '../../../src/server/auth/service';
import { handleLogout, handlePasswordLogin, handlePasswordResetRequest, type HandlerContext } from '../../../src/server/auth/http';
import type { TransactionalQueryable } from '../../../src/server/auth/session';

const token = 'a'.repeat(64); // authored fixture, never a real credential
const ctx = (service: AuthService): HandlerContext => ({service, ownOrigin:'https://cardalog.invalid', origin:'https://cardalog.invalid', contentType:'application/json', csrfHeader:'fixture', cookieHeader:'cardalog_csrf=fixture; cardalog_session=fixture-session'});
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); vi.restoreAllMocks(); });

it.each(['\n','\r\n'])('parses Mailpit decoded Text with %j line endings, with or without terminal newline', newline => {
  for (const suffix of ['', newline]) {
    expect(mailToken(`Paste token:${newline}${newline}${token}${suffix}`)).toBe(token);
    expect(mailToken(`Paste token:${newline}${newline}${token}${newline}${newline}Do not share.${suffix}`)).toBe(token);
  }
});
it.each([undefined, null, 4, '', 'no token', `\n\nshort\n`, `\n\n${token}!\n`, `\n\n${token}\n\n${token}\n`])('rejects missing/malformed/ambiguous Text without exposing it (%#)', text => {
  expect(() => mailToken(text)).toThrow('SMTP message missing or ambiguous opaque token');
});

it('exhausted anonymous credential budget cannot stop logout; Origin and CSRF still fail closed', async () => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
  vi.stubEnv('POC_AUTH_RATE_LIMIT','true');
  const service = {passwordEnabled:()=>true,logout:vi.fn(async()=>{})} as unknown as AuthService;
  const context = ctx(service);
  for(let n=0;n<30;n++) expect((await handlePasswordLogin(context,{})).status).toBe(422);
  expect((await handlePasswordLogin(context,{})).status).toBe(429);
  for(const denied of [{origin:'https://attacker.invalid'}, {csrfHeader:null}, {cookieHeader:'cardalog_session=fixture-session'}]) {
    expect((await handleLogout({...context,...denied})).status).toBe(403);
    expect(service.logout).not.toHaveBeenCalled();
  }
  const result = await handleLogout(context);
  expect(result.status).toBe(200);
  expect(service.logout).toHaveBeenCalledExactlyOnceWith('fixture-session');
  expect(result.setCookies).toEqual([expect.stringContaining('Max-Age=0')]);
  expect((await handlePasswordLogin(context,{})).status).toBe(429);
});

it('existing and missing reset HTTP responses finish before gated SMTP, after committed issuance only', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve=>{release=resolve;});
  const events: string[]=[];
  const deliver=vi.fn(async()=>{events.push('smtp');await gate;events.push('delivered');});
  const query=vi.fn(async(sql:string, values?:unknown[])=>({rows:sql.startsWith('SELECT id FROM') && values?.[0]==='exists@example.invalid'?[{id:'fixture-user'}]:[],rowCount:1}));
  const db:TransactionalQueryable={query,transaction:async fn=>{const result=await fn({query});events.push('committed');return result;}};
  const service=new AuthService({db,config:{enabled:true},deliver});
  try {
    let existingDone=false;
    const existing=handlePasswordResetRequest(ctx(service),{email:'exists@example.invalid'}).then(r=>{existingDone=true;return r;});
    const missing=await handlePasswordResetRequest(ctx(service),{email:'absent@example.invalid'});
    // Bounded microtask drain, not a wall-clock sleep; the mail dependency remains gated.
    for(let n=0;n<100;n++) await Promise.resolve();
    expect(existingDone).toBe(true);
    expect(await existing).toEqual(missing);
    expect(events).toEqual(['committed','smtp']);
    expect(deliver).toHaveBeenCalledTimes(1);
    const raw=deliver.mock.calls as unknown as [[{token:string}]];
    expect(JSON.stringify(query.mock.calls)).not.toContain(raw[0][0].token);
  } finally {release();}
  for(let n=0;n<10;n++) await Promise.resolve();
  expect(events).toEqual(['committed','smtp','delivered']);
});
it('does not schedule mail when guarded token commit fails',async()=>{
  const deliver=vi.fn(async()=>{});
  const query=vi.fn(async()=>({rows:[{id:'fixture-user'}],rowCount:1}));
  const db:TransactionalQueryable={query,transaction:async()=>{throw new Error('commit failed');}};
  const service=new AuthService({db,config:{enabled:true},deliver});
  const response=await handlePasswordResetRequest(ctx(service),{email:'exists@example.invalid'});
  expect(response.status).toBe(500);expect(deliver).not.toHaveBeenCalled();
});
it.each(['failure','closed','saturated'] as const)('reset response remains identical for existing/missing accounts when mail is %s',async mode=>{
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  let release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;});
  const deliver=vi.fn(async()=>{if(mode==='failure') throw new Error('secret-mail-error');await gate;});
  const query=vi.fn(async(sql:string,values?:unknown[])=>({rows:sql.startsWith('SELECT id FROM')&&values?.[0]==='exists@example.invalid'?[{id:'fixture-user'}]:[],rowCount:1}));
  const db:TransactionalQueryable={query,transaction:async fn=>fn({query})};
  const service=new AuthService({db,config:{enabled:true},deliver});
  try {
    if(mode==='closed') await service.closeMailDelivery();
    if(mode==='saturated') for(let n=0;n<4;n++) await service.resetRequest('exists@example.invalid');
    const existing=await handlePasswordResetRequest(ctx(service),{email:'exists@example.invalid'});
    const missing=await handlePasswordResetRequest(ctx(service),{email:'absent@example.invalid'});
    expect(existing.status).toBe(200);expect(existing).toEqual(missing);
    expect(deliver).toHaveBeenCalledTimes(mode==='closed'?0:mode==='saturated'?4:1);
  } finally {release();await service.closeMailDelivery();}
});
