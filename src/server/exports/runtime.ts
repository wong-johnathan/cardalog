import "server-only";
import { getAuthService } from "../auth/runtime";
import { readSessionToken } from "../auth/cookie";
import { getSharingDatabase } from "../sharing/runtime";
import { ExportService } from "./service";
import { handleExportRequest } from "./http";
export function exportRoute(request: Request, kind: "csv" | "decklist") {
  return handleExportRequest(request, kind, async () => {
    const token = readSessionToken(request.headers.get("cookie"));
    const actor = token ? await getAuthService().resolveSubject(token) : null;
    // Shared exports still recheck public inventory consent even for an owner.
    return new ExportService(getSharingDatabase(), actor);
  });
}
