import { AccessBoundary } from "../../../src/components/shell/AppShell";
import { TransactionView } from "../../../src/components/deals/TransactionView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Transaction", robots: { index: false, follow: false } };

export default async function TransactionPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return (
    <>
      <h1>Transaction</h1>
      <AccessBoundary verified>
        <TransactionView reservationId={id} />
      </AccessBoundary>
    </>
  );
}
