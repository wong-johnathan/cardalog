import { moderationRoute } from "../../../../src/server/moderation/runtime";
export const POST = (request: Request) => moderationRoute(request, "ACT");
