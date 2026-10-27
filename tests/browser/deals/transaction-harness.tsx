import {createRoot} from 'react-dom/client';
import {TransactionView} from '../../../src/components/deals/TransactionView';
// Production transaction view; the spec intercepts /api/transactions/status
// with either the seller-private or buyer-safe projection.
const root=createRoot(document.getElementById('fixture')!);
Object.assign(window,{unmountTransaction:()=>root.unmount()});
root.render(<main id="main"><TransactionView reservationId="30000000-0000-4000-8000-000000000001"/></main>);
