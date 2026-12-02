import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { CatalogueReader } from "./service";
import { handleCatalogueRequest, type CatalogueAction } from "./http";
import { readSessionToken } from "../auth/cookie";
import { resolveInventoryActor } from "../inventory/runtime";
import { OwnerCompletionReader, handleOwnerCompletionRequest } from "./owner-completion";
import { fixtureCatalogueEnabled } from "../../worker/demo";
let db: PrismaClient | undefined;
export function getCatalogueDb() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("CATALOGUE_DATABASE_REQUIRED");
  db ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  return db;
}
export function getCatalogueReader() {
  // Explicit demo flag, never a production rights/source enablement flag.
  return new CatalogueReader(getCatalogueDb(), fixtureCatalogueEnabled(process.env));
}
export function catalogueRoute(request: Request, action: CatalogueAction) { return handleCatalogueRequest(request, action, getCatalogueReader); }
export function ownerCompletionRoute(request: Request) {
  return handleOwnerCompletionRequest(request, async req => {
    if (!readSessionToken(req.headers.get("cookie"))) return null;
    const db = getCatalogueDb();
    const actor = await resolveInventoryActor(db, req);
    return actor ? new OwnerCompletionReader(db, actor, fixtureCatalogueEnabled(process.env)) : null;
  });
}
