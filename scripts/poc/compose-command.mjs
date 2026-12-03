import { existsSync } from "node:fs";

const standalone = "/opt/data/home/.local/bin/docker-compose";
// Explicit override wins. The existing local standalone remains supported;
// hosted runners use the real Docker Compose plugin, never a NAS-only path.
export function composeInvocation(override, hasStandalone = existsSync(standalone)) {
  const binary = override ?? (hasStandalone ? standalone : "docker");
  return { binary, prefix: binary === "docker" ? ["compose"] : [] };
}

// The default deployment never builds. Select the source-build override
// explicitly when proving the exact checkout in CI or a local smoke run.
export function composeFileArgs(mode, resolveFile = file => file) {
  if (mode !== "pull" && mode !== "build") throw new Error("COMPOSE_MODE_REQUIRED");
  const files = mode === "build" ? ["docker-compose.yml", "docker-compose.build.yml"] : ["docker-compose.yml"];
  return files.flatMap(file => ["-f", resolveFile(file)]);
}
