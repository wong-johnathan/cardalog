import { catalogueRoute } from "../../../../../../src/server/catalogue/runtime";
export const GET = (request: Request) => catalogueRoute(request, "HISTORY");
