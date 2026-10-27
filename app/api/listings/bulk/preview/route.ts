import { listingsRoute } from "@/server/listings/runtime";
export const POST = (request: Request) => listingsRoute(request, "BULK_PREVIEW");
