import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, symlinkSync, existsSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { expect, it } from "vitest";
import { packRuntimeDependencies } from "../../scripts/docker/runtime-deps.mjs";

const roots = ["prisma", "tsx", "pg", "zod", "server-only", "nodemailer", "@prisma/client", "@prisma/adapter-pg"];

function fixture() {
  const temp = mkdtempSync(join(tmpdir(), "runtime-graph-"));
  const source = join(temp, "build", "node_modules"), target = join(temp, "runtime", "node_modules");
  const write = (path: string, contents: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  };
  const link = (at: string, to: string) => {
    mkdirSync(dirname(at), { recursive: true });
    symlinkSync(relative(dirname(at), to), at);
  };
  const store = join(source, ".pnpm");
  const modulePath = (name: string) => join(store, name.replaceAll("/", "+") + "@1", "node_modules", name);
  for (const name of [...roots, "dependency", "vitest"]) {
    const pkg = modulePath(name);
    write(join(pkg, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    write(join(pkg, "payload.txt"), name);
    if (name !== "dependency" && name !== "vitest") link(join(source, name), pkg);
  }
  link(join(modulePath("prisma"), "..", "dependency"), modulePath("dependency"));
  link(join(store, "node_modules", "dependency"), modulePath("dependency"));
  link(join(store, "node_modules", "vitest"), modulePath("vitest"));
  for (const bin of ["prisma", "tsx"]) write(join(source, ".bin", bin), "fixture executable");

  // Next's already generated standalone dependency graph stays in the target.
  write(join(target, ".pnpm", "prisma@1", "node_modules", "prisma", "payload.txt"), "partial trace");
  write(join(target, ".pnpm", "next@1", "node_modules", "next", "payload.txt"), "next trace");
  return { temp, source, target, modulePath, link, cleanup: () => rmSync(temp, { recursive: true, force: true }) };
}

it("copies only the locked tooling graph with portable links and retains standalone web packages", () => {
  const f = fixture();
  try {
    expect(packRuntimeDependencies(f.source, f.target)).toBe(roots.length + 1);
    expect(readFileSync(join(f.target, "prisma", "payload.txt"), "utf8")).toBe("prisma");
    expect(readFileSync(join(f.target, ".pnpm", "prisma@1", "node_modules", "dependency", "payload.txt"), "utf8")).toBe("dependency");
    expect(readFileSync(join(f.target, ".pnpm", "node_modules", "dependency", "payload.txt"), "utf8")).toBe("dependency");
    expect(readFileSync(join(f.target, ".bin", "prisma"), "utf8")).toBe("fixture executable");
    expect(readFileSync(join(f.target, ".pnpm", "next@1", "node_modules", "next", "payload.txt"), "utf8")).toBe("next trace");
    expect(readlinkSync(join(f.target, "prisma"))).toBe(readlinkSync(join(f.source, "prisma")));
    expect(existsSync(join(f.target, ".pnpm", "vitest@1"))).toBe(false);
    expect(existsSync(join(f.target, ".pnpm", "node_modules", "vitest"))).toBe(false);
  } finally { f.cleanup(); }
});

it("fails on unexpected external links without copying an unpinned dependency", () => {
  const f = fixture();
  try {
    f.link(join(f.modulePath("prisma"), "external"), f.temp);
    expect(() => packRuntimeDependencies(f.source, f.target)).toThrow("INVALID_PNPM_LINK_TARGET");
    expect(existsSync(join(f.target, "prisma"))).toBe(false);
  } finally { f.cleanup(); }
});

it("Docker runtime copies the assembled image exactly once and keeps the original pinned tools", () => {
  const file = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8");
  expect(file.match(/FROM node:26\.5\.1-bookworm-slim/g)).toHaveLength(2);
  expect(file).toContain("pnpm@10.34.8 -- pnpm install --frozen-lockfile");
  expect(file).toContain("cp -a .next/standalone/. /runtime/");
  expect(file).toContain("cp -a .next/static/. /runtime/.next/static/");
  expect(file).toContain("cp -a src prisma ops finance prisma.config.ts tsconfig.json /runtime/");
  expect(file.match(/COPY --from=build /g)).toHaveLength(1);
  expect(file).toContain("COPY --from=build --chown=node:node /runtime/ ./");
  expect(file).not.toContain("COPY --from=build --chown=node:node /app ./");
  expect(file).toContain("USER node");
  expect(file).toContain("CMD [\"node\", \"server.js\"]");
});
