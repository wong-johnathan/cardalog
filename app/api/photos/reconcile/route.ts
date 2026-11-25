import { photosRoute } from "@/server/photos/runtime";
export const POST = (request: Request) => photosRoute(request, "RECONCILE");
