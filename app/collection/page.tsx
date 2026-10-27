import { AccessBoundary } from "../../src/components/shell/AppShell";
import { CollectionView } from "../../src/components/collection/CollectionView";

export const dynamic = "force-dynamic";
export const metadata = { title: "Collection", robots: { index: false, follow: false } };

export default async function CollectionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const variantId = typeof query.variant_id === "string" ? query.variant_id : undefined;
  return (
    <>
      <h1>Collection</h1>
      <AccessBoundary>
        <CollectionView {...(variantId ? { variantId } : {})} />
      </AccessBoundary>
    </>
  );
}
