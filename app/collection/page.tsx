import { AccessBoundary } from "../../src/components/shell/AppShell";
import { CollectionView } from "../../src/components/collection/CollectionView";
import { GameSchema, IdSchema } from "../../src/contracts/common";
import Link from "next/link";

export const dynamic = "force-dynamic";
export const metadata = { title: "Collection", robots: { index: false, follow: false } };

export default async function CollectionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  const game = query.game === undefined || query.game === "ALL" ? undefined : GameSchema.safeParse(query.game);
  const variant = query.variant_id === undefined ? undefined : IdSchema.safeParse(query.variant_id);
  const valid = (!game || game.success) && (!variant || variant.success);
  const selectedGame = game?.success ? game.data : undefined;
  const variantId = variant?.success ? variant.data : undefined;
  return (
    <>
      <h1>Collection</h1>
      <AccessBoundary>
        {valid ? (
          <CollectionView key={selectedGame ?? "ALL"} {...(selectedGame ? { game: selectedGame } : {})} {...(variantId ? { variantId } : {})} />
        ) : (
          <div className="notice danger" role="alert">
            <p>Invalid collection game or variant.</p>
            <Link href="/collection">Open all games</Link>
          </div>
        )}
      </AccessBoundary>
    </>
  );
}
