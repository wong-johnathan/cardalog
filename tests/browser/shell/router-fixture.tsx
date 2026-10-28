import type {AnchorHTMLAttributes} from 'react';
// Component-harness routing adapter only; application routing is exercised on
// actual / and auth pages by shell.spec.ts. No production auth is replaced here.
export function usePathname(){return '/collection';}
export default function Link({prefetch:unusedPrefetch,...props}:AnchorHTMLAttributes<HTMLAnchorElement>&{prefetch?:boolean}){
  void unusedPrefetch;
  return <a {...props}/>;
}
