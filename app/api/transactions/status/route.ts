import { dealsRoute } from "@/server/deals/runtime";
export const GET = (request: Request) => dealsRoute(request, "STATUS");
