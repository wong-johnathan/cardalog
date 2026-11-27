import {afterEach,expect,it,vi} from 'vitest';
vi.mock('server-only',()=>({}));
import { ResetMailSupervisor } from '../../../src/server/auth/reset-mail';
import type { AuthMail } from '../../../src/server/auth/service';
const mail={to:'synthetic@example.invalid',kind:'RESET' as const,token:'authored-fixture'};
afterEach(()=>{vi.useRealTimers();vi.restoreAllMocks();});
it('bounds concurrent work without a queue; catches failures and releases settled slots',async()=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  let release!:()=>void;
  const gate=new Promise<void>(r=>{release=r;});
  const deliver=vi.fn(async()=>{await gate;throw new Error('SECRET_EMAIL_TOKEN');});
  const supervisor=new ResetMailSupervisor(deliver);
  for(let n=0;n<4;n++) expect(supervisor.submit(mail)).toBe(true);
  for(let n=0;n<100;n++) expect(supervisor.submit(mail)).toBe(false);
  await Promise.resolve();expect(deliver).toHaveBeenCalledTimes(4);
  release();await supervisor.shutdown();
  expect(supervisor.submit(mail)).toBe(false);
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/SECRET_EMAIL_TOKEN|synthetic@example|authored-fixture/);
});
it('timeout aborts, retains ownership until actual settlement and never starts more than four stuck transports',async()=>{
  vi.useFakeTimers();vi.spyOn(console,'warn').mockImplementation(()=>{});
  const signals:AbortSignal[]=[];
  const finishes:Array<()=>void>=[];
  const deliver=vi.fn((_mail:AuthMail, signal?:AbortSignal)=>new Promise<void>(resolve=>{signals.push(signal!);finishes.push(resolve);}));
  const supervisor=new ResetMailSupervisor(deliver);
  for(let n=0;n<4;n++) supervisor.submit(mail);
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(signals.every(s=>s.aborted)).toBe(true);
  expect(supervisor.submit(mail)).toBe(false);
  expect(deliver).toHaveBeenCalledTimes(4);
  finishes.forEach(f=>f());
  for(let n=0;n<10;n++) await Promise.resolve();
  expect(supervisor.submit(mail)).toBe(true);
  await Promise.resolve();finishes[4]!();await supervisor.shutdown();
  expect(vi.getTimerCount()).toBe(0);
});
it('shutdown aborts active delivery, rejects new submissions, drains cooperative transports',async()=>{
  vi.spyOn(console,'warn').mockImplementation(()=>{});
  let aborted=false;
  const supervisor=new ResetMailSupervisor(async(_mail,signal)=>{
    await new Promise<void>(resolve=>{signal!.addEventListener('abort',()=>{aborted=true;resolve();},{once:true});});
  });
  supervisor.submit(mail);await Promise.resolve();await supervisor.shutdown();
  expect(aborted).toBe(true);expect(supervisor.submit(mail)).toBe(false);
});
it('shutdown itself is bounded even for an uncooperative adapter',async()=>{
  vi.useFakeTimers();vi.spyOn(console,'warn').mockImplementation(()=>{});
  let finish!:()=>void;
  const supervisor=new ResetMailSupervisor(()=>new Promise<void>(r=>{finish=r;}));
  supervisor.submit(mail);await Promise.resolve();
  const closed=supervisor.shutdown();await vi.advanceTimersByTimeAsync(1000);await closed;
  expect(supervisor.submit(mail)).toBe(false);finish();
});
it('success frees a slot and clears its deadline',async()=>{
  vi.useFakeTimers();const deliver=vi.fn(async()=>{});
  const supervisor=new ResetMailSupervisor(deliver);supervisor.submit(mail);
  for(let n=0;n<10;n++) await Promise.resolve();
  expect(vi.getTimerCount()).toBe(0);expect(deliver).toHaveBeenCalledTimes(1);
  await supervisor.shutdown();
});
