import { dealsRoute } from "@/server/deals/runtime";
export const POST = (request: Request) => dealsRoute(request, "RESERVE_PREVIEW");
