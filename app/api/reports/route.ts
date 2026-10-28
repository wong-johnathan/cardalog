import { moderationRoute } from "@/server/moderation/runtime";
export const GET = (request: Request) => moderationRoute(request, "REPORTS");
export const POST = (request: Request) => moderationRoute(request, "REPORT");
