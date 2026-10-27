import { inventoryRoute } from "@/server/inventory/runtime";
export const GET = (request: Request) => inventoryRoute(request, "READ");
export const POST = (request: Request) => inventoryRoute(request, "ADD");
export const PATCH = (request: Request) => inventoryRoute(request, "COST");
