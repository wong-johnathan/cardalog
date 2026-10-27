import { listingsRoute } from "@/server/listings/runtime";
export const GET = (request: Request) => listingsRoute(request, "LIST");
export const POST = (request: Request) => listingsRoute(request, "CREATE");
