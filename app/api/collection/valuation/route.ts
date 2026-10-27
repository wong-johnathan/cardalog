import { valuationRoute } from "../../../../src/server/inventory/runtime";
export const GET = (request: Request) => valuationRoute(request);
