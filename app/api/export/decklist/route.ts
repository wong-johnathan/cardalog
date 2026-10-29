import { exportRoute } from "@/server/exports/runtime";
export const dynamic = "force-dynamic";
export function GET(request: Request) { return exportRoute(request, "decklist"); }
