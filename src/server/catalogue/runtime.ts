import "server-only";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../generated/prisma/client";
import { CatalogueReader } from "./service";
import { handleCatalogueRequest, type CatalogueAction } from "./http";
let db: PrismaClient | undefined;
export function getCatalogueReader() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("CATALOGUE_DATABASE_REQUIRED");
  db ??= new PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  // Explicit demo flag, never a production rights/source enablement flag.
  return new CatalogueReader(db, process.env.CATALOGUE_MODE === "fixture");
}
export function catalogueRoute(request: Request, action: CatalogueAction) { return handleCatalogueRequest(request, action, getCatalogueReader); }
