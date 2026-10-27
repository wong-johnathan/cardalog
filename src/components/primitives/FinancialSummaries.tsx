import type {ReactNode} from 'react';
// Authorized owner-only content slots. Domain pages supply server-authoritative
// values, coverage and provenance; this primitive never calculates money.
export function FinancialSummaries({current,realized}:{current:ReactNode;realized:ReactNode}){
  return <div className="summary-pair"><section className="panel"><h2>Current TCG inventory value (USD)</h2>{current}</section><section className="panel"><h2>Realized gross trading P/L (USD)</h2>{realized}<p className="support">Before untracked fees, shipping and tax; agreed deal amounts, not verified payments.</p></section></div>;
}
