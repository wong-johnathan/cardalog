import "server-only";
import type { PrismaClient } from "../generated/prisma/client";
import {
  MarketplaceListingSchema, MarketplacePageSchema, MarketplaceQuerySchema,
  type MarketplaceListing, type MarketplacePage,
} from "../../contracts/listings";
import { IdSchema } from "../../contracts/common";
import { APPROVED_TCGCSV_VARIANT_SQL, HAS_TCGCSV_VARIANT_SQL } from "../inventory/valuation";

const ORDERS = {
  price: 'l.unit_price_cents ASC,l.id ASC',
  price_desc: 'l.unit_price_cents DESC,l.id ASC',
  name: 'c.name ASC,l.id ASC',
  name_desc: 'c.name DESC,l.id ASC',
} as const;

type MarketplaceRow = Omit<MarketplaceListing, "unit_price" | "seller" | "reference"> & {
  seller_id: string;
  unit_price_cents: string;
  display_name: string; verified: boolean; completed_review_count: number; completed_rating_sum: number; reference_count: number;
  reference_cents: string | null; reference_as_of: string | null;
  reference_freshness: "CURRENT" | "STALE" | null;
};

// Revocation restricts provider-derived public metadata and reference prices,
// not the user's stored listings or lots. Custom/demo listings remain intact.
const visible = `(NOT ${HAS_TCGCSV_VARIANT_SQL} OR ${APPROVED_TCGCSV_VARIANT_SQL})`;
export class MarketplaceReader {
  constructor(private readonly db: Pick<PrismaClient, "$queryRawUnsafe" | "$transaction">) {}

  async browse(raw: unknown): Promise<MarketplacePage> {
    return this.page(raw, null);
  }

  private async page(raw: unknown, listingId: string | null): Promise<MarketplacePage> {
    const query = MarketplaceQuerySchema.parse(raw);
    const offset = (query.page - 1) * query.page_size;
    return this.db.$transaction(async (tx) => {
      const [count] = await tx.$queryRawUnsafe<{ total_count: number }[]>(`
        SELECT count(*)::int total_count
        FROM "Listing" l JOIN "Variant" v ON v.id=l.variant_id JOIN "Printing" p ON p.id=v.printing_id JOIN "Card" c ON c.id=p.card_id
        WHERE l.status='ACTIVE' AND l.quantity>0 AND ($1='ALL' OR c.game_code::text=$1) AND ($2='' OR c.name ILIKE '%'||$2||'%')
          AND ${visible}
          AND ($3::uuid IS NULL OR l.id=$3::uuid)`, query.game, query.q, listingId);
      const rows = await tx.$queryRawUnsafe<MarketplaceRow[]>(`
      SELECT l.id listing_id,l.seller_id,l.variant_id,p.card_id,p.id printing_id,c.game_code::text game,c.name,p.set_code,p.collector_number,
        v.language,v.finish,l.condition,l.quantity,l.unit_price_cents::text,l.location,l.note,
        coalesce((SELECT jsonb_agg(jsonb_build_object('photo_id',lp.id,'image_url','/api/photos/'||lp.id::text,'position',lp.position,'label',lp.label) ORDER BY lp.position,lp.id)
          FROM "ListingPhoto" lp WHERE lp.listing_id=l.id AND lp.finalized_at IS NOT NULL),'[]'::jsonb) photos,
        up.display_name,
        (u.google_sub IS NOT NULL OR EXISTS(SELECT 1 FROM "AuthToken" at WHERE at.user_id=u.id AND at.kind='VERIFY' AND at.consumed_at IS NOT NULL)) verified,
        coalesce(tr.review_count,0)::int completed_review_count,coalesce(tr.rating_sum,0)::int completed_rating_sum,
        (SELECT count(*)::int FROM "Reference" rf WHERE rf.subject_id=l.seller_id) reference_count,
        pp.value_cents::text reference_cents,to_char(pp.as_of AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') reference_as_of,
        CASE WHEN pp.as_of IS NULL OR pp.as_of>transaction_timestamp() THEN NULL
             WHEN pp.as_of<transaction_timestamp()-interval '24 hours' THEN 'STALE' ELSE 'CURRENT' END reference_freshness
      FROM "Listing" l JOIN "Variant" v ON v.id=l.variant_id JOIN "Printing" p ON p.id=v.printing_id
      JOIN "Card" c ON c.id=p.card_id JOIN "User" u ON u.id=l.seller_id JOIN "UserProfile" up ON up.user_id=u.id
      LEFT JOIN LATERAL (SELECT count(rv.id)::int review_count,coalesce(sum(rv.rating),0)::int rating_sum FROM "Review" rv
        JOIN "Reservation" rr ON rr.id=rv.reservation_id WHERE rr.seller_id=l.seller_id AND rv.reviewer_id=rr.buyer_id AND rr.status='COMPLETED') tr ON true
      -- Select the latest exact quote including NULL, so a missing current
      -- observation never falls back to an older non-null or foreign quote.
      LEFT JOIN LATERAL (
        SELECT value_cents,as_of FROM "PricePoint" x
        WHERE x.variant_id=l.variant_id AND x.source='TCGCSV' AND x.currency='USD'
          AND x.quote_type='MARKET' AND x.source_scope='FINISH'
          AND ${APPROVED_TCGCSV_VARIANT_SQL}
        ORDER BY x.as_of DESC LIMIT 1
      ) pp ON true
      WHERE l.status='ACTIVE' AND l.quantity>0 AND ($1='ALL' OR c.game_code::text=$1) AND ($2='' OR c.name ILIKE '%'||$2||'%')
        AND ${visible}
        AND ($5::uuid IS NULL OR l.id=$5::uuid)
      ORDER BY ${ORDERS[query.sort]} LIMIT $3::int OFFSET $4::int`, query.game, query.q, query.page_size, offset, listingId);
      const projected = rows.map((row) => ({
      listing_id: row.listing_id, variant_id: row.variant_id, card_id: row.card_id, printing_id: row.printing_id,
      game: row.game, name: row.name, set_code: row.set_code, collector_number: row.collector_number,
      language: row.language, finish: row.finish, condition: row.condition, quantity: row.quantity,
      unit_price: { amount_cents: row.unit_price_cents, currency: "USD" as const }, location: row.location, note: row.note,
      photos: row.photos,
      seller: { seller_id: row.seller_id, display_name: row.display_name, verified: row.verified,
        completed_review_count: row.completed_review_count, completed_rating_sum: row.completed_rating_sum, reference_count: row.reference_count },
      reference: row.reference_cents !== null && row.reference_as_of && row.reference_freshness
        ? { amount_cents: row.reference_cents, currency: "USD" as const, as_of: row.reference_as_of,
          source: "TCGCSV" as const, quote_type: "MARKET" as const, source_scope: "FINISH" as const, freshness: row.reference_freshness } : null,
      }));
      return MarketplacePageSchema.parse({ rows: projected, page: query.page, page_size: query.page_size, total: count?.total_count ?? 0 });
    }, { isolationLevel: "RepeatableRead" });
  }

  async read(rawListingId: string): Promise<MarketplaceListing> {
    const listingId = IdSchema.parse(rawListingId);
    const page = await this.page({ q: "", page: 1, page_size: 1, sort: "price" }, listingId);
    const listing = page.rows[0];
    if (!listing) throw new Error("NOT_FOUND");
    return MarketplaceListingSchema.parse(listing);
  }
}
