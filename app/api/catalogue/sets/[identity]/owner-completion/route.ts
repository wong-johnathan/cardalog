import { ownerCompletionRoute } from "../../../../../../src/server/catalogue/runtime";
export const dynamic = "force-dynamic";
export const GET = (request: Request) => ownerCompletionRoute(request);
