import { photoReadRoute } from "@/server/photos/runtime";

export const GET = (request: Request) => {
  const photoId = new URL(request.url).pathname.split("/").filter(Boolean).pop() ?? "";
  return photoReadRoute(request, photoId);
};
