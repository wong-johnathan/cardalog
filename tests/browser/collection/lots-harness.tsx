import {createRoot} from 'react-dom/client';
import {LotPanel} from '../../../src/components/collection/LotPanel';
// Production lot panel; the spec intercepts /api/collection/lots and the
// mutation endpoints with explicit server-authoritative fixtures.
const root=createRoot(document.getElementById('fixture')!);
Object.assign(window,{unmountLots:()=>root.unmount()});
root.render(<main id="main"><LotPanel variantId="20000000-0000-4000-8000-000000000001"/></main>);
