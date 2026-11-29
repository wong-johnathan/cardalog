import "server-only";

// Server-enforced deployment switch (ADR-004). Read ONLY from server process
// environment. Never read a value supplied by request JSON, query, headers or
// cookies: there is no client-controlled path to disable password auth, and no
// per-user toggle. Default "true" (enabled) when unset or unrecognized.
export function passwordAuthEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const raw = env.AUTH_PASSWORD_ENABLED;
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  if (value === "false" || value === "0" || value === "no" || value === "off") return false;
  return true;
}

export type PasswordAuthConfig = Readonly<{ enabled: boolean }>;
// Explicit deployment-only disable; unset preserves the existing dual mode.
export function googleAuthEnabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return env.AUTH_GOOGLE_ENABLED !== "false";
}

export function readPasswordAuthConfig(env: Readonly<Record<string, string | undefined>> = process.env): PasswordAuthConfig {
  return { enabled: passwordAuthEnabled(env) };
}
