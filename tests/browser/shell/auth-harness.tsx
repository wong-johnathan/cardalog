import {createRoot} from 'react-dom/client';
import {AppShell,AccessBoundary} from '../../../src/components/shell/AppShell';
// Real production boundaries; only Next routing adapters are replaced by the
// browser bundler. Session responses are explicitly intercepted in the spec.
const root=createRoot(document.getElementById('fixture')!);
Object.assign(window,{unmountSession:()=>root.unmount()});
root.render(<AppShell>
  <h1>Session presentation fixture</h1>
  <section aria-label="Signed-in content"><AccessBoundary><p>Private fixture content</p></AccessBoundary></section>
  <section aria-label="Verified content"><AccessBoundary verified><p>Verified fixture content</p></AccessBoundary></section>
  <section aria-label="Operator content"><AccessBoundary operator><p>Operator fixture content</p></AccessBoundary></section>

</AppShell>);
