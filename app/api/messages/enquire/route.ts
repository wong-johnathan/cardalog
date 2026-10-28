import { messagesRoute } from "@/server/messages/runtime";
export const POST = (request: Request) => messagesRoute(request, "ENQUIRE");
