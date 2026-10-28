import { listingsRoute } from "@/server/listings/runtime";
export const GET = (request: Request) => listingsRoute(request, "READ");
export const PATCH = (request: Request) => listingsRoute(request, "EDIT");
export const DELETE = (request: Request) => listingsRoute(request, "CLOSE");
