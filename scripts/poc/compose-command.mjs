import { existsSync } from "node:fs";

const standalone = "/opt/data/home/.local/bin/docker-compose";
// Explicit override wins. The existing local standalone remains supported;
// hosted runners use the real Docker Compose plugin, never a NAS-only path.
export function composeInvocation(override, hasStandalone = existsSync(standalone)) {
  const binary = override ?? (hasStandalone ? standalone : "docker");
  return { binary, prefix: binary === "docker" ? ["compose"] : [] };
}
