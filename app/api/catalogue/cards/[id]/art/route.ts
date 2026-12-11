import { getCatalogueDb } from "../../../../../../src/server/catalogue/runtime";
import { catalogueColumns, catalogueFrom, catalogueScopeSql } from "../../../../../../src/server/catalogue/query";
import { CatalogueRecordSchema } from "../../../../../../src/contracts/catalogue";
import { IdSchema } from "../../../../../../src/contracts/common";
import { artworkConfig, ArtworkCache } from "../../../../../../src/server/artwork/cache";

export const dynamic = "force-dynamic";
let cache: ArtworkCache | null | undefined;
const unavailable = () => new Response(null, {status: 404, headers: {"Cache-Control": "no-store"}});
export async function GET(request: Request, {params}: {params: Promise<{id: string}>}) {
  try {
    if (cache === undefined) {
      const config = artworkConfig(process.env);
      cache = config ? new ArtworkCache(config) : null;
    }
    const id = IdSchema.safeParse((await params).id);
    if (!cache || !id.success) return unavailable();
    const scope = catalogueScopeSql("ALL", undefined, "live");
    const rows = await getCatalogueDb().$queryRawUnsafe<unknown[]>(`SELECT ${catalogueColumns} ${catalogueFrom} WHERE ${scope.where} AND v.id=$1::uuid LIMIT 1`, id.data);
    const row = CatalogueRecordSchema.safeParse(rows[0]);
    if (!row.success) return unavailable();
    const target = cache.target(row.data);
    if (!target) return unavailable();
    const image = await cache.get(row.data, new URL(request.url).searchParams.get("fill") === "1");
    return image ? new Response(Buffer.from(image), {headers: {"Content-Type": target.contentType, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"}}) : unavailable();
  } catch { return unavailable(); }
}
