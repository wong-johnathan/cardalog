'use client';
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {PasswordLoginRequestSchema,PasswordRegisterRequestSchema,PasswordResetRequestSchema,PasswordResetConfirmSchema,PasswordChangeRequestSchema,VerifyEmailRequestSchema,SessionStatusSchema} from '../../contracts/auth';
import {safeReturn} from './safe-return';
import {useAuth} from './AppShell';

// Double-submit CSRF echo (B2 double-submit pattern, TECHNICAL_DESIGN §8). The
// server primes a readable (non-HttpOnly) SameSite=Lax `cardalog_csrf` cookie on
// GET /api/auth/session and rotates it on login/register. Every mutating auth
// request must echo that cookie value in the `X-CSRF-Token` header for B2's
// mutationGuard (src/server/auth/csrf.ts); the httpOnly session token is separate
// and never participates. These names are the closed B2 contract — keep in sync.
const CSRF_COOKIE_NAME='cardalog_csrf';
const CSRF_HEADER_NAME='X-CSRF-Token';
function readCsrfToken():string|null{
  if(typeof document==='undefined')return null;
  for(const part of document.cookie.split(';')){
    const trimmed=part.trim();const eq=trimmed.indexOf('=');
    if(eq===-1)continue;
    if(trimmed.slice(0,eq)===CSRF_COOKIE_NAME){try{return decodeURIComponent(trimmed.slice(eq+1));}catch{return null;}}
  }
  return null;
}
async function ensureCsrfToken():Promise<string|null>{
  const present=readCsrfToken();
  if(present)return present;
  // Cookie not primed yet (e.g. session GET still in flight on first visit).
  // Prime it via a session refresh, which sets the readable CSRF cookie, then
  // re-read. A failed prime falls through to a clear 403 error on submit.
  try{await fetch('/api/auth/session',{cache:'no-store',credentials:'same-origin'});}catch{/* submit surfaces the error */}
  return readCsrfToken();
}

export type AuthMode='login'|'register'|'reset-request'|'reset-confirm'|'change'|'verify';
const modes={
  login:{title:'Sign in',action:'Sign in with email',endpoint:'login',schema:PasswordLoginRequestSchema,fields:['email','password']},
  register:{title:'Create account',action:'Create account',endpoint:'register',schema:PasswordRegisterRequestSchema,fields:['display_name','email','password']},
  'reset-request':{title:'Reset password',action:'Request password reset',endpoint:'reset-request',schema:PasswordResetRequestSchema,fields:['email']},
  'reset-confirm':{title:'Choose a new password',action:'Reset password',endpoint:'reset-confirm',schema:PasswordResetConfirmSchema,fields:['token','new_password']},
  change:{title:'Change password',action:'Change password',endpoint:'change',schema:PasswordChangeRequestSchema,fields:['current_password','new_password']},
  verify:{title:'Verify email',action:'Verify email',endpoint:'verify',schema:VerifyEmailRequestSchema,fields:['token']},
} as const;
const fields:Record<string,{label:string;type:string;autoComplete:string;help?:string}>={
  display_name:{label:'Display name',type:'text',autoComplete:'nickname'},
  email:{label:'Email',type:'email',autoComplete:'email'},
  password:{label:'Password',type:'password',autoComplete:'current-password'},
  current_password:{label:'Current password',type:'password',autoComplete:'current-password'},
  new_password:{label:'New password',type:'password',autoComplete:'new-password',help:'Use at least 8 characters.'},
  token:{label:'Verification or reset token',type:'text',autoComplete:'off',help:'Use the token provided for this request. Tokens and passwords are never saved as drafts.'},
};
export function AuthForm({mode,passwordEnabled,googleEnabled=true,returnTo,reason}:{mode:AuthMode;passwordEnabled:boolean;googleEnabled?:boolean;returnTo?:string|undefined;reason?:string|undefined}){
  const config=modes[mode];
  const [busy,setBusy]=useState(false);
  const inFlight=useRef(false);
  const [error,setError]=useState('');
  const [issues,setIssues]=useState<Record<string,string>>({});
  const [success,setSuccess]=useState('');
  const [reportRevision,setReportRevision]=useState(0);
  const summary=useRef<HTMLDivElement>(null);
  const outcome=useRef<HTMLDivElement>(null);
  const {refresh}=useAuth();
  // Focus only after React commits the notice. A requestAnimationFrame can
  // precede a concurrent commit, especially for repeated identical failures.
  useEffect(()=>{if(error)summary.current?.focus();},[error,reportRevision]);
  useEffect(()=>{if(success)outcome.current?.focus();},[success]);
  function report(message:string){setError(message);setReportRevision(value=>value+1);}
  async function google(){
    if(inFlight.current)return;inFlight.current=true;setBusy(true);setError('');setSuccess('');
    try{
      const response=await fetch('/api/auth/google/start',{cache:'no-store',credentials:'same-origin'});
      const body=await response.json();
      // B2 intentionally supplies NOT_CONFIGURED rather than a real redirect.
      // Do not invent a handshake, store private return state or fake success.
      if(!response.ok || !body.ok)throw new Error('UNAVAILABLE');
      report('Google sign-in is not configured in this local build. No authentication took place. You can retry when it is available.');
    }catch{report('Google sign-in could not be started. No authentication was confirmed. Try again.');}
    finally{inFlight.current=false;setBusy(false);}
  }
  async function submit(e:FormEvent<HTMLFormElement>){
    e.preventDefault();if(inFlight.current || !passwordEnabled)return;
    const form=e.currentTarget;
    const values=Object.fromEntries(new FormData(form));
    const parsed=config.schema.safeParse(values);
    setSuccess('');setIssues({});setError('');
    if(!parsed.success){
      const next:Record<string,string>={};
      for(const issue of parsed.error.issues){const field=String(issue.path[0]);next[field]=field.includes('password') && mode!=='login'?'Use 8–1024 characters.':'Check this field and try again.';}
      setIssues(next);report('Check the highlighted fields. Nothing was submitted.');return;
    }
    inFlight.current=true;setBusy(true);
    try{
      const csrf=await ensureCsrfToken();
      const headers:Record<string,string>={'Content-Type':'application/json'};
      if(csrf)headers[CSRF_HEADER_NAME]=csrf;
      const response=await fetch(`/api/auth/password/${config.endpoint}`,{method:'POST',headers,credentials:'same-origin',cache:'no-store',body:JSON.stringify(parsed.data)});
      // Clear credential/token inputs after every attempt, including failure.
      for(const element of Array.from(form.elements)){if(element instanceof HTMLInputElement && (element.type==='password'||element.name==='token'))element.value='';}
      const body=await response.json();
      if(!response.ok || body.ok!==true){
        const code=body.error?.code;
        report(code==='UNAUTHENTICATED'?'Sign-in was not accepted, or your session expired. Check your details and try again.':code==='FORBIDDEN'?'Your request was rejected. This may be a stale security token — try again, or reload the page.':code==='VALIDATION'?'The request was not accepted. Check the fields and enter your credentials again.':'This action could not be confirmed. No success is assumed. Try again.');
        return;
      }
      if(mode==='login'||mode==='register'){
        const session=await fetch('/api/auth/session',{credentials:'same-origin',cache:'no-store'});
        const body=await session.json();const parsed=SessionStatusSchema.safeParse(body.data);
        if(!session.ok || body.ok!==true || !parsed.success || !parsed.data.authenticated){report('A signed-in session could not be confirmed. Please sign in again; no pending action will be replayed.');return;}
        window.dispatchEvent(new Event('cardalog-auth-changed'));
        window.location.assign(safeReturn(returnTo));return;
      }
      if(mode==='verify' && body.data?.email_verified!==true){report('Email verification could not be confirmed. The token may be expired or invalid.');return;}
      if(mode==='reset-confirm' && body.data?.reset!==true || mode==='change' && body.data?.changed!==true || mode==='reset-request' && body.data?.accepted!==true){report('The result could not be confirmed. Try again.');return;}
      setSuccess(mode==='reset-request'?'Request accepted. If a reset is available for this account, follow its instructions.':mode==='verify'?'Your email is verified. Refresh your account status before continuing.':'Password updated. Sign in again if your session has expired.');
      await refresh();
    }catch{
      for(const element of Array.from(form.elements)){if(element instanceof HTMLInputElement && (element.type==='password'||element.name==='token'))element.value='';}
      report('The service could not be reached. No successful change is assumed. Enter your credentials again to retry.');
    }finally{inFlight.current=false;setBusy(false);}
  }
  return <article className="panel auth-panel">
    <p className="eyebrow">Your Cardalog account</p><h1>{config.title}</h1>
    {reason==='expired'&&<p className="notice warning">Your session expired. Sign in again, then review and resubmit your action. Nothing will be replayed automatically.</p>}
    {reason==='disabled'&&<p className="notice danger">This account is unavailable. Protected actions are blocked.</p>}
    {reason==='google-cancelled'&&<p className="notice">Google sign-in was cancelled. Choose a sign-in method to try again.</p>}
    {reason==='google-error'&&<p className="notice danger">Google sign-in was not completed. Try again when the service is available.</p>}
    <p className="support">Return only to a safe Cardalog page after sign-in. Passwords and tokens are never saved as drafts. Signing in does not automatically submit any previous action.</p>
    {error&&<div ref={summary} tabIndex={-1} role="alert" className="notice danger"><p>{error}</p>{Object.entries(issues).length>0&&<ul>{Object.entries(issues).map(([field,message])=><li key={field}><a href={`#auth-${field}`}>{fields[field]?.label}: {message}</a></li>)}</ul>}</div>}
    {success&&<div ref={outcome} tabIndex={-1} role="status" className="notice">{success}</div>}
    {googleEnabled&&(mode==='login'||mode==='register'||!passwordEnabled)&&<section><h2>Continue with Google</h2><button className="primary" onClick={google} disabled={busy}>{busy?'Checking…':'Continue with Google'}</button></section>}
    {!passwordEnabled?<section><p className="notice">Email/password sign-in is unavailable for this deployment.</p><p className="support">This includes account creation, reset, password changes and token verification. There is no account setting to enable it. Existing sessions are not signed out by this deployment setting.</p></section>:<section><h2>{mode==='login'||mode==='register'?'Email and password':config.title}</h2><form onSubmit={submit} noValidate aria-busy={busy}>{config.fields.map(name=>{
      const field=fields[name]!;const password=name==='password';
      return <div className="field" key={name}><label htmlFor={`auth-${name}`}>{field.label}</label><input id={`auth-${name}`} name={name} type={field.type} autoComplete={password&&mode==='register'?'new-password':field.autoComplete} required disabled={busy} aria-invalid={Boolean(issues[name])} aria-describedby={`${field.help||password&&mode==='register'?`auth-${name}-help `:''}${issues[name]?`auth-${name}-error`:''}`.trim()||undefined}/>{(field.help||password&&mode==='register')&&<p className="support" id={`auth-${name}-help`}>{field.help||'Use at least 8 characters.'}</p>}{issues[name]&&<p className="field-error" id={`auth-${name}-error`}>{issues[name]}</p>}</div>;
    })}<button type="submit" className="primary" disabled={busy}>{busy?'Checking…':config.action}</button></form></section>}
    <nav className="auth-links" aria-label="Account access"><a href="/sign-in">Sign in</a><a href="/register">Create account</a>{passwordEnabled&&<a href="/reset-password">Reset password</a>}<a href="/catalogue">Back to catalogue</a></nav>
  </article>;
}
