import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { FiltersSort } from '../../../src/components/filters/FiltersSort';
function Harness() {
  const [applied, setApplied] = useState({game: 'ALL', sort: 'name', finish: ''});
  const [fail,setFail]=useState(false);
  return <main id="main"><h1>Production component interaction fixture</h1><p>Test-only options; not a catalogue read model.</p><label><input style={{width:44,margin:0}} type="checkbox" checked={fail} onChange={e=>setFail(e.target.checked)}/>Inject consumer failure (fixture only)</label><input aria-label="Search" defaultValue="unchanged search"/><FiltersSort applied={applied} defaults={{game:'ALL',sort:'name',finish:''}} count={Number(applied.game !== 'ALL') + Number(Boolean(applied.finish))} summary={`${applied.game} · ${applied.sort} · ${applied.finish}`} onApply={async next=>{if(fail)throw new Error('FIXTURE_FAILURE');setApplied(next);}} onClear={async() => {if(fail)throw new Error('FIXTURE_FAILURE');setApplied({...applied,game:'ALL',finish:''});}}>
    {(draft, update) => <><label htmlFor="sort">Sort</label><select id="sort" value={draft.sort} onChange={e => update({...draft,sort:e.target.value})}><option value="name">Name</option><option value="recent">Recent (fixture only)</option></select><label htmlFor="finish">Finish</label><select id="finish" value={draft.finish} onChange={e => update({...draft,finish:e.target.value})}><option value="">Any finish</option><option value="foil">Foil (fixture only)</option></select>{Array.from({length:12},(_,i)=><p key={i}>Scrollable supporting description {i+1}</p>)}</>}
  </FiltersSort><output style={{overflowWrap:'anywhere'}} aria-label="Applied">{JSON.stringify(applied)}</output><button>Background action</button></main>;
}
createRoot(document.getElementById('fixture')!).render(<Harness/>);
