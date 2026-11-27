import { describe,expect,it,vi } from 'vitest';
vi.mock('server-only',()=>({}));
vi.mock('../../../src/components/shell/AppShell',()=>({useAuth:()=>({refresh:async()=>{}})}));
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AuthForm } from '../../../src/components/shell/AuthForm';
import { allowPocAuthAttempt } from '../../../src/server/auth/rate-limit';
import { contextFromRequest } from '../../../src/server/auth/next-response';
import { NextRequest } from 'next/server';
import type { AuthService } from '../../../src/server/auth/service';

describe('PoC rendered policy and single-process budget',()=>{
  it('removes Google from rendered password-only UI without removing default dual-auth UI',()=>{
    expect(renderToStaticMarkup(createElement(AuthForm,{mode:'login',passwordEnabled:true,googleEnabled:false}))).not.toContain('Continue with Google');
    expect(renderToStaticMarkup(createElement(AuthForm,{mode:'login',passwordEnabled:true}))).toContain('Continue with Google');
  });
  it('bounds attempts without trusting IP/forwarded headers and resets only with its fixed window',()=>{
    vi.stubEnv('POC_AUTH_RATE_LIMIT','true');
    try {for(let n=0;n<30;n++) expect(allowPocAuthAttempt(100_000)).toBe(true);expect(allowPocAuthAttempt(100_001)).toBe(false);expect(allowPocAuthAttempt(160_000)).toBe(true);} finally {vi.unstubAllEnvs();}
  });
  it('uses exact configured public authority behind proxy and rejects forged host',()=>{
    vi.stubEnv('CARDALOG_TRUSTED_ORIGIN','https://poc.example.invalid');
    try {
      const req=(host:string)=>new NextRequest('http://web:3000/api/auth/password/login',{headers:{host,origin:'https://poc.example.invalid','x-forwarded-proto':'https','x-forwarded-host':'poc.example.invalid'}});
      expect(contextFromRequest({} as AuthService,req('poc.example.invalid')).ownOrigin).toBe('https://poc.example.invalid');
      expect(contextFromRequest({} as AuthService,req('attacker.invalid')).ownOrigin).toBeNull();
    } finally {vi.unstubAllEnvs();}
  });
});
