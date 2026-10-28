import { inventoryRoute } from "@/server/inventory/runtime";
export const POST = (request: Request) => inventoryRoute(request, "RECLASSIFY");
