import { trustRoute } from "../../../src/server/trust/runtime";
export const POST = (request: Request) => trustRoute(request, "REFERENCE");
