import { inventoryRoute } from "@/server/inventory/runtime";
export const PUT = (request: Request) => inventoryRoute(request, "KEEP");
