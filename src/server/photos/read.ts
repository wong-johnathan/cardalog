import "server-only";
import { IdSchema } from "../../contracts/common";
import { sniffImageMime } from "../listings/pricing";

export type PhotoReadRow = Readonly<{ key: string; public: boolean; owner: boolean }>;
export type PhotoReadDependencies = Readonly<{
  resolve: (request: Request, photoId: string) => Promise<PhotoReadRow | null>;
  fetch: (key: string) => Promise<Uint8Array | null>;
}>;

const privateMiss = () => new Response(null, {
  status: 404,
  headers: { "Cache-Control": "private, no-store", "Vary": "Cookie", "X-Content-Type-Options": "nosniff" },
});

export async function handlePhotoRead(request: Request, rawPhotoId: string, deps: PhotoReadDependencies): Promise<Response> {
  let photoId: string;
  try { photoId = IdSchema.parse(rawPhotoId); } catch { return privateMiss(); }
  try {
    const row = await deps.resolve(request, photoId);
    if (!row || (!row.public && !row.owner)) return privateMiss();
    const bytes = await deps.fetch(row.key);
    if (!bytes) return privateMiss();
    const mime = sniffImageMime(bytes);
    if (!mime) return privateMiss();
    return new Response(bytes as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": mime,
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": row.public ? "public, max-age=300" : "private, no-store",
        ...(row.public ? {} : { "Vary": "Cookie" }),
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch { return privateMiss(); }
}
