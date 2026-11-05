import { photosRoute } from "@/server/photos/runtime";

export const PATCH = (request: Request) => photosRoute(request, "SAVE");
