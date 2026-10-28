import {createRoot} from 'react-dom/client';
import {ValuationSummary} from '../../../src/components/collection/ValuationSummary';
// Production valuation summary; the exact InventoryValuation DTO is supplied by
// the spec through window.__valuation before this bundle runs.
const root=createRoot(document.getElementById('fixture')!);
declare global {interface Window{__valuation?:unknown}}
root.render(<main id="main"><ValuationSummary valuation={window.__valuation as never}/></main>);
