import type { Metadata } from "next";
import Link from "next/link";
import { MarketplaceQuerySchema } from "../../src/contracts/listings";
import { getCatalogueDb } from "../../src/server/catalogue/runtime";
import { MarketplaceReader } from "../../src/server/listings/public";
import { GAME_LABELS, formatCents, FINISH_LABELS } from "../../src/components/catalogue/money";
import { CONDITION_LABELS } from "../../src/components/collection/money";
import styles from "../../src/components/marketplace/marketplace.module.css";
import { EnquireButton } from "../../src/components/marketplace/EnquireButton";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Marketplace", robots: { index: false, follow: false } };

export default async function MarketplacePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams;
  const query = MarketplaceQuerySchema.safeParse(raw);
  if (!query.success) return <><h1>Marketplace</h1><p className="notice danger">Invalid marketplace filters.</p><Link href="/marketplace">Reset filters</Link></>;
  const { game, q, sort, page, page_size } = query.data;
  const scope = game === "ALL" ? "" : `?game=${encodeURIComponent(game)}`;
  const pageHref = (number: number) => `/marketplace?${new URLSearchParams({ game, q, sort, page: String(number), page_size: String(page_size) })}`;
  let result;
  try { result = await new MarketplaceReader(getCatalogueDb()).browse(query.data); } catch { /* Never disclose database errors. */ }
  return <>
    <h1>{game === "ALL" ? "Marketplace" : `${GAME_LABELS[game]} marketplace`}</h1>
    <p className="support">Browse available physical singles. Prices are seller asking prices in USD; Cardalog does not process payments.</p>
    <div className="actions"><Link className="button" href={`/marketplace/sell${scope}`}>My listings</Link><Link className="button" href={`/catalogue${scope}`}>Browse catalogue</Link></div>
    <form method="get" action="/marketplace" className="panel" style={{margin: "16px 0"}}>
      <input type="hidden" name="game" value={game}/>
      <div className="field"><label htmlFor="market-search">Search listings</label><input id="market-search" name="q" defaultValue={q}/></div>
      <div className="field"><label htmlFor="market-sort">Sort by</label><select id="market-sort" name="sort" defaultValue={sort}><option value="price">Lowest asking price</option><option value="price_desc">Highest asking price</option><option value="name">Name A–Z</option><option value="name_desc">Name Z–A</option></select></div>
      <button className="button primary" type="submit">Apply filters</button>
    </form>
    {!result ? <p className="notice" role="status">Marketplace is unavailable right now.</p> : <>
      <p className="support">{result.total} active {result.total === 1 ? "listing" : "listings"}</p>
      {result.rows.length === 0 ? <p className="panel">No listings match this view yet.</p> : <div className={styles.grid}>
        {result.rows.map(row => <article key={row.listing_id} className={`panel ${styles.listing}`}>
          <p className="eyebrow">{GAME_LABELS[row.game]} · {row.set_code} #{row.collector_number}</p>
          <h2><Link href={`/cards/${encodeURIComponent(row.variant_id)}`}>{row.name}</Link></h2>
          {row.photos.length > 0 && <div className={styles.photos}>{row.photos.map(photo => (
            // Read the opaque, same-origin photo route only. Never build storage URLs.
            // eslint-disable-next-line @next/next/no-img-element
            <img key={photo.photo_id} src={photo.image_url} alt={photo.label || "Listing photo"} loading="lazy" />
          ))}</div>}
          <p>{FINISH_LABELS[row.finish] ?? row.finish} · {CONDITION_LABELS[row.condition] ?? row.condition} · {row.quantity} available</p>
          <p><strong>{formatCents(row.unit_price.amount_cents)}</strong> <span className="support">USD / copy</span></p>
          {row.reference
            ? <p className="support">TCGCSV market reference: {formatCents(row.reference.amount_cents)} USD · {row.reference.freshness === "STALE" ? "Stale · " : ""}{row.reference.as_of.slice(0, 10)} UTC · finish-level, not condition-specific</p>
            : <p className="support">Market reference unavailable</p>}
          <p>Seller: {row.seller.display_name}{row.seller.verified ? " · Verified" : ""}</p>
          <p className="support">{row.seller.completed_review_count} completed reviews · {row.seller.reference_count} references</p>
          {row.location && <p>Location: {row.location}</p>}
          {row.note && <p>{row.note}</p>}
          <EnquireButton listingId={row.listing_id} sellerId={row.seller.seller_id} game={row.game}/>
        </article>)}
      </div>}
      <nav aria-label="Marketplace pages" className="actions">
        {page > 1 && <Link className="button" href={pageHref(page - 1)}>Previous</Link>}
        <span>Page {page}</span>
        {page * result.page_size < result.total && <Link className="button" href={pageHref(page + 1)}>Next</Link>}
      </nav>
    </>}
  </>;
}
