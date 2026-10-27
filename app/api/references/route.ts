import { trustRoute } from "@/server/trust/runtime";
export const POST = (request: Request) => trustRoute(request, "REFERENCE");
