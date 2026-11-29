'use client';

import {useEffect, useId, useRef, useState, type ReactNode, type KeyboardEvent} from 'react';

export const GAMES = [
  ['ALL','All games'], ['MTG','Magic: The Gathering'], ['POKEMON','Pokemon'],
  ['GA','Grand Archive'], ['RIFTBOUND','Riftbound'], ['LORCANA','Lorcana'],
] as const;
export type ViewFilters = {game: string};
export type FiltersSortProps<T extends ViewFilters> = {
  applied: T;
  defaults: T;
  count: number;
  summary: string;
  onApply: (draft:T) => void | Promise<void>;
  onClear: () => void | Promise<void>;
  children?: (draft:T, update:(next:T)=>void) => ReactNode;
};

// One control tree at every breakpoint. Consumers own validated query state,
// supported facets/sorts, read reconciliation and URL/history; never preferences.
export function FiltersSort<T extends ViewFilters>({applied,defaults,count,summary,onApply,onClear,children}:FiltersSortProps<T>) {
  const id=useId();
  const dialog=useRef<HTMLDialogElement>(null);
  const opener=useRef<HTMLButtonElement>(null);
  const closeButton=useRef<HTMLButtonElement>(null);
  const oldOverflow=useRef('');
  const locked=useRef(false);
  const inFlight=useRef(false);
  const lifetime=useRef({active:true});
  const [draft,setDraft]=useState(applied);
  const [isOpen,setIsOpen]=useState(false);
  useEffect(()=>{const current=lifetime.current;current.active=true;return()=>{current.active=false;if(locked.current)document.body.style.overflow=oldOverflow.current;};},[]);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  function open() {
    if(inFlight.current || locked.current)return;
    setDraft(structuredClone(applied)); setError('');
    oldOverflow.current=document.body.style.overflow;
    dialog.current?.showModal(); setIsOpen(true); locked.current=true; document.body.style.overflow='hidden'; closeButton.current?.focus();
  }
  function close() {
    if(inFlight.current)return;
    finishClose();
  }
  function finishClose() {
    dialog.current?.close();
    // Native close queues its event, but restores focus synchronously. Release
    // our lock in the same turn so a keyboard reopen cannot see stale state.
    restore();
  }
  function restore() {
    // A queued close from a previous opening must not unlock a reopened modal.
    if(dialog.current?.open || !locked.current)return;
    setIsOpen(false); locked.current=false; document.body.style.overflow=oldOverflow.current; opener.current?.focus({preventScroll:true});
  }
  function trap(e:KeyboardEvent<HTMLDialogElement>) {
    if(e.key!=='Tab') return;
    const controls=Array.from(dialog.current!.querySelectorAll<HTMLElement>('button:not(:disabled),select:not(:disabled),input:not(:disabled),textarea:not(:disabled),a[href],[tabindex="0"]')).filter(el=>el.getClientRects().length>0 && !el.closest('[inert]'));
    const first=controls[0],last=controls.at(-1);
    if(e.shiftKey && document.activeElement===first){e.preventDefault();last?.focus();}
    else if(!e.shiftKey && document.activeElement===last){e.preventDefault();first?.focus();}
  }
  async function apply() {
    if(inFlight.current) return;
    if(!GAMES.some(([game])=>game===draft.game)){setError('Choose a supported game.');return;}
    inFlight.current=true;setBusy(true);setError('');closeButton.current?.focus();
    try {await onApply(structuredClone(draft));if(lifetime.current.active)finishClose();}
    catch {if(lifetime.current.active)setError('Filters were not applied. Your previous view is unchanged. Try Apply again.');}
    finally {inFlight.current=false;if(lifetime.current.active)setBusy(false);}
  }
  async function clear() {
    if(inFlight.current)return;
    inFlight.current=true;setBusy(true);setError('');opener.current?.focus();
    try{await onClear();}catch{if(lifetime.current.active)setError('Filters could not be cleared. Your previous view is unchanged. Try again.');}
    finally{inFlight.current=false;if(lifetime.current.active){setBusy(false);opener.current?.focus();}}
  }
  return <div className="filter-toolbar">
    <p className="support filter-summary">{summary}<span> · {count} {count===1?'filter':'filters'}</span></p>
    <div className="actions"><button type="button" ref={opener} onClick={open} aria-disabled={busy} aria-haspopup="dialog" aria-controls={id}>Filters &amp; sort</button>
      {count>0 && <button type="button" onClick={clear} disabled={busy}>Clear filters</button>}</div>
    {error && !isOpen && <p role="alert" className="notice danger">{error}</p>}
    <dialog id={id} ref={dialog} className="filter-dialog" aria-labelledby={`${id}-title`} aria-describedby={`${id}-help`} onClose={restore} onKeyDown={trap} onCancel={e=>{e.preventDefault();if(!busy)close();}} onClick={e=>{
      if(e.target!==e.currentTarget || busy)return;
      const r=e.currentTarget.getBoundingClientRect();
      if(e.clientX<r.left || e.clientX>r.right || e.clientY<r.top || e.clientY>r.bottom)close();
    }}>
      <header className="dialog-header"><h2 id={`${id}-title`}>Filters &amp; sort</h2><button type="button" ref={closeButton} onClick={close} aria-disabled={busy}>Close</button></header>
      <div className="dialog-body" aria-busy={busy}>
        <p id={`${id}-help`} className="support">Changes are not applied yet. Close, Cancel, Escape or clicking outside discards changes. Search and your saved preferred game are unchanged.</p>
        <p role="status" className="support">{busy?'Loading the requested view…':JSON.stringify(draft)!==JSON.stringify(applied)?'Draft changed — not applied.':'Current applied choices copied into draft — not applied again.'}</p>
        <fieldset aria-label="Draft filters" disabled={busy} inert={busy} style={{border:0,padding:0,margin:0,minWidth:0}}><div className="field"><label htmlFor={`${id}-game`}>Game</label><select id={`${id}-game`} value={draft.game} onChange={e=>setDraft({...draft,game:e.target.value})} disabled={busy}>{GAMES.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></div>
        {children?.(draft,setDraft)}
        </fieldset>
        {error && <p role="alert" className="notice danger">{error}</p>}
      </div>
      <footer className="dialog-footer"><button type="button" onClick={()=>{setDraft(structuredClone(defaults));setError('');}} disabled={busy}>Reset</button><button type="button" onClick={close} disabled={busy}>Cancel</button><button type="button" className="primary" onClick={apply} disabled={busy}>{busy?'Applying…':'Apply'}</button></footer>
    </dialog>
  </div>;
}
