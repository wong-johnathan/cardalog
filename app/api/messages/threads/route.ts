import { messagesRoute } from "../../../../src/server/messages/runtime";
export const GET = (request: Request) => messagesRoute(request, "THREADS");
