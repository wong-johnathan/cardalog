import { messagesRoute } from "../../../../src/server/messages/runtime";
export const POST = (request: Request) => messagesRoute(request, "ENQUIRE");
