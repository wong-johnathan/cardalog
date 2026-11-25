import "server-only";

// Compare browser Origin to the authority received by this server. Next's
// production Request URL may omit the listening port, while Host retains it.
// Forwarded authority headers are intentionally ignored.
export function isSameOriginMutation(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin || request.headers.get("sec-fetch-site") === "cross-site") return false;

  const url = new URL(request.url);
  const host = request.headers.get("host");
  if (host === null) return origin === url.origin;
  if (!host || /[\s\\/?#@,]/.test(host)) return false;

  try {
    return origin === new URL(`${url.protocol}//${host}`).origin;
  } catch {
    return false;
  }
}
