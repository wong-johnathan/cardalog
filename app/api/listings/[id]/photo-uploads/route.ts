import { photosRoute } from "@/server/photos/runtime";
export const GET = (request: Request) => photosRoute(request, "UPLOADS");
