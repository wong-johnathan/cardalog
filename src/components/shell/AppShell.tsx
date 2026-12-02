'use client';

import {Fragment,createContext,useCallback,useContext,useEffect,useRef,useState,type ReactNode} from 'react';
import Link from 'next/link';
import {usePathname} from 'next/navigation';
import {SessionStatusSchema,type SessionStatus} from '../../contracts/auth';
import {GameWorkspaceNav,useGameScope} from './GameWorkspaceNav';
import {currentGameSection,gameSectionHref} from './game-navigation';

type AuthState={status:SessionStatus|null; unavailable:boolean;refresh:()=>Promise<void>};
const AuthContext=createContext<AuthState>({status:null,unavailable:false,refresh:async()=>{}});
export const useAuth=()=>useContext(AuthContext);
export function AppShell({children}:{children:ReactNode}) {
  const pathname=usePathname();
  const game=useGameScope();
  const [status,setStatus]=useState<SessionStatus|null>(null);
  const [unavailable,setUnavailable]=useState(false);
  const generation=useRef({value:0});
  const refresh=useCallback(async()=>{
    const lifetime=generation.current;
    const request=++lifetime.value;
    try{
      const response=await fetch('/api/auth/session',{cache:'no-store',credentials:'same-origin'});
      const body=await response.json();
      const parsed=SessionStatusSchema.safeParse(body.data);
      if(!response.ok || body.ok!==true || !parsed.success)throw new Error('SESSION_UNAVAILABLE');
      if(request===lifetime.value){setStatus(parsed.data);setUnavailable(false);}
    }catch{if(request===lifetime.value){setStatus(null);setUnavailable(true);}}
  },[]);
  useEffect(()=>{
    const lifetime=generation.current;
    let mounted=true;
    void Promise.resolve().then(()=>{if(mounted)return refresh();});
    const visible=()=>{if(document.visibilityState==='visible')void refresh();};
    window.addEventListener('focus',refresh);document.addEventListener('visibilitychange',visible);
    window.addEventListener('cardalog-auth-changed',refresh);
    return()=>{mounted=false;lifetime.value++;window.removeEventListener('focus',refresh);document.removeEventListener('visibilitychange',visible);window.removeEventListener('cardalog-auth-changed',refresh);};
  },[refresh]);
  const entries=[['Catalogue','/catalogue','M3 3h14v14H3z M7 3v14'],['Collection','/collection','M4 5h12v12H4z M7 2h12v12'],['Market','/marketplace','M3 8h14v9H3z M3 8l2-5h10l2 5 M8 17v-5h4v5'],['Messages','/messages','M3 3h14v11H8l-5 3z'],['Account','/account','M10 2a3 3 0 1 0 0 6a3 3 0 1 0 0-6 M3 18v-3a7 7 0 0 1 14 0v3']];
  return <AuthContext value={{status,unavailable,refresh}}>
    <a className="skip-link" href="#main">Skip to main content</a>
    <header className="site-header"><div className="header-inner"><Link className="wordmark" href="/" prefetch={false} aria-label="Cardalog home"><svg viewBox="0 0 28 32" fill="none" aria-hidden="true"><rect x="2" y="2" width="18" height="25" rx="3" stroke="currentColor" strokeWidth="1.75"/><rect x="8" y="6" width="18" height="24" rx="3" fill="var(--soft)" stroke="currentColor" strokeWidth="1.75"/></svg>Cardalog</Link>
    <nav className="primary-nav" aria-label="Primary">{entries.map(([label,href,icon])=><a key={href} href={href==='/catalogue'||href==='/collection'||href==='/marketplace'?gameSectionHref(href,game):href} aria-current={pathname===href || pathname.startsWith(href+'/') || href==='/catalogue' && ['/catalogue','/sets','/prices/movers'].includes(currentGameSection(pathname)??'')?'page':undefined}><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden="true"><path d={icon}/></svg><span>{label}</span></a>)}</nav></div><GameWorkspaceNav pathname={pathname} game={game}/></header>
    <main id="main" className="main" tabIndex={-1}><OperatorEntry/>{children}</main>
    <footer className="site-footer">English physical singles · USD references · No payments handled by Cardalog.</footer>
  </AuthContext>;
}

export function AccessBoundary({children,verified=false,operator=false}:{children:ReactNode;verified?:boolean;operator?:boolean}){
  const {status,unavailable,refresh}=useAuth();
  const pathname=usePathname();
  const game=useGameScope();
  const section=currentGameSection(pathname);
  // Only preserve the public game selector through sign-in. Variant IDs,
  // other query fields and pending actions are intentionally not replayed.
  const returnTo=section && (game!=='ALL' || pathname==='/marketplace/sell') ? gameSectionHref(section,game) : pathname;
  if(unavailable)return <div className="notice danger" role="alert"><p>Access could not be checked. Private information is hidden.</p><button onClick={()=>void refresh()}>Retry access check</button></div>;
  if(!status)return <p role="status">Checking your session…</p>;
  if(!status.authenticated)return <div className="notice"><p>Sign in to view this private area. If your session expired, review and resubmit your action after signing in; nothing is replayed automatically.</p><a className="button primary" href={`/sign-in?returnTo=${encodeURIComponent(returnTo)}`}>Sign in</a></div>;
  if(operator && !status.user.operator)return <p className="notice">You do not have access to this area.</p>;
  if(verified && !status.user.email_verified)return <div className="notice warning"><p>Verify your email before selling or enabling sharing.</p><a className="button" href="/verify-email">Verify email</a><button onClick={()=>void refresh()}>Refresh verification status</button></div>;
  // Reset private component state if the session refresh switches identity.
  return <Fragment key={status.user.id}>{children}</Fragment>;
}
export function OperatorEntry(){const {status}=useAuth();return status?.authenticated&&status.user.operator?<p><a className="button" href="/moderation">Operator reports</a></p>:null;}
