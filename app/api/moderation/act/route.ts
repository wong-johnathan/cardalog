import { moderationRoute } from "@/server/moderation/runtime";
export const POST = (request: Request) => moderationRoute(request, "ACT");
