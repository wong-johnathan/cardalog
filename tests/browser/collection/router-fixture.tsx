import type {AnchorHTMLAttributes} from 'react';
// Component-harness routing adapter only. Application routing is exercised on
// the real /collection and /transactions pages, not replaced here. The real
// components that import these adapters render an <a> instead of a Next Link.
export function usePathname(){return '/collection';}
export default function Link({prefetch:unusedPrefetch,...props}:AnchorHTMLAttributes<HTMLAnchorElement>&{prefetch?:boolean}){
  void unusedPrefetch;
  return <a {...props}/>;
}
