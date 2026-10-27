import { messagesRoute } from "@/server/messages/runtime";
export const GET = (request: Request) => messagesRoute(request, "THREADS");
