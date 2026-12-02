import Link from "next/link";
import { GameSchema, IdSchema } from "../../../src/contracts/common";
import { GAME_LABELS } from "../../../src/components/catalogue/money";
import { AccessBoundary } from "../../../src/components/shell/AppShell";
import { SellerWorkspace } from "../../../src/components/marketplace/SellerWorkspace";

export const dynamic = "force-dynamic";
export const metadata = { title: "My listings", robots: { index: false, follow: false } };

export default async function SellerPage({searchParams}: {searchParams: Promise<Record<string,string|string[]|undefined>>}) {
  const params = await searchParams;
  const parsed = GameSchema.safeParse(params.game);
  const game = parsed.success ? parsed.data : undefined;
  const variant = IdSchema.safeParse(params.variant_id);
  return <>
    <h1>{game ? GAME_LABELS[game] + " · My listings" : "My listings"}</h1>
    <div className="actions"><Link className="button" href={game ? `/marketplace?game=${game}` : "/marketplace"}>Marketplace</Link><Link className="button" href={game ? `/catalogue?game=${game}` : "/catalogue"}>Choose a card to sell</Link></div>
    {(params.game !== undefined && params.game !== "ALL" && !game) || (params.variant_id !== undefined && !variant.success)
      ? <p className="notice danger">Invalid game or variant selection.</p>
      : <AccessBoundary verified><SellerWorkspace key={`${game ?? "ALL"}:${variant.success ? variant.data : ""}`} {...(game ? {game} : {})} {...(variant.success ? {variantId: variant.data} : {})}/></AccessBoundary>}
  </>;
}
