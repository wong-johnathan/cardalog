import "server-only";

const invalidAuthority = /[\s\\/?#@,]/;

function trustedOrigin(): URL | null {
  const configured = process.env.CARDALOG_TRUSTED_ORIGIN;
  if (!configured) return null;
  try {
    const url = new URL(configured);
    if ((url.protocol !== "http:" && url.protocol !== "https:")
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash
      || configured !== url.origin) return null;
    return url;
  } catch {
    return null;
  }
}

function receivedHost(request: Request): string | null {
  const host = request.headers.get("host");
  if (host === null) return new URL(request.url).host;
  if (!host || invalidAuthority.test(host)) return null;
  try {
    const parsed = new URL(`http://${host}`);
    return parsed.pathname === "/" && !parsed.search && !parsed.hash ? parsed.host : null;
  } catch {
    return null;
  }
}

// CARDALOG_TRUSTED_ORIGIN is operator-controlled and exact. Request URL scheme
// is not authority: Next may derive it from untrusted x-forwarded-proto before
// this policy runs. Host remains checked for routing integrity; when absent only
// the host (never the scheme) of a synthetic/direct Request URL is used.
export function isSameOriginMutation(request: Request): boolean {
  const configured = trustedOrigin();
  const origin = request.headers.get("origin");
  if (!configured || !origin || request.headers.get("sec-fetch-site") === "cross-site") return false;

  return origin === configured.origin && receivedHost(request) === configured.host;
}
