import { cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, rmSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

// Next's standalone output traces web dependencies, but deliberately does not
// include the Prisma migration CLI or TSX admin/worker entrypoints. Use the
// already installed, frozen pnpm dependency graph for those entrypoints, not a
// second independent dependency installation or an entire dev node_modules.
const roots = ["prisma", "tsx", "pg", "zod", "server-only", "nodemailer", "@prisma/client", "@prisma/adapter-pg"];
const bins = ["prisma", "tsx"];

function inside(parent, child) {
  const path = relative(parent, child);
  return path !== "" && !path.startsWith(".." + sep) && path !== ".." && !isAbsolute(path);
}

export function packRuntimeDependencies(sourcePath, targetPath) {
  const source = realpathSync(sourcePath), target = resolve(targetPath);
  if (source === target || inside(source, target) || inside(target, source)) throw new Error("RUNTIME_DEPS_SEPARATE_TARGET_REQUIRED");
  const store = join(source, ".pnpm");
  const keys = new Set();

  const visitLink = link => {
    if (!lstatSync(link).isSymbolicLink() || isAbsolute(readlinkSync(link))) throw new Error("EXPECTED_PORTABLE_PNPM_LINK");
    // Check both the lexical path and the resolved target. No dependency link
    // may refer outside the locked build's virtual package store.
    const lexical = resolve(dirname(link), readlinkSync(link));
    const real = realpathSync(link);
    if (!inside(source, lexical) || !inside(store, real)) throw new Error("INVALID_PNPM_LINK_TARGET");
    const key = relative(store, real).split(sep)[0];
    if (key === "node_modules") throw new Error("EXPECTED_VERSIONED_PNPM_PACKAGE");
    if (keys.has(key)) return;
    keys.add(key);
    walkLinks(join(store, key), visitLink);
  };
  function walkLinks(dir, visit) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) visit(path);
      else if (entry.isDirectory()) walkLinks(path, visit);
    }
  }
  for (const root of roots) visitLink(join(source, root));

  // Standalone may contain a traced *subset* of packages shared with the TSX
  // processes. Replace only those selected package directories with their
  // complete locked contents; retain Next's separately traced package graph.
  const copyEntry = (from, to) => {
    mkdirSync(dirname(to), { recursive: true });
    rmSync(to, { recursive: true, force: true });
    cpSync(from, to, { recursive: true, dereference: false, verbatimSymlinks: true });
  };
  for (const key of keys) copyEntry(join(store, key), join(target, ".pnpm", key));
  for (const root of roots) copyEntry(join(source, root), join(target, root));
  for (const bin of bins) copyEntry(join(source, ".bin", bin), join(target, ".bin", bin));

  // Retain the matching aliases in pnpm's internal hoisted lookup directory,
  // without hoisting any further packages outside the selected closure.
  const hoisted = join(store, "node_modules");
  walkLinks(hoisted, link => {
    const path = realpathSync(link);
    if (inside(store, path) && keys.has(relative(store, path).split(sep)[0])) {
      if (isAbsolute(readlinkSync(link))) throw new Error("EXPECTED_PORTABLE_PNPM_LINK");
      copyEntry(link, join(target, ".pnpm", "node_modules", relative(hoisted, link)));
    }
  });
  return keys.size;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, target] = process.argv.slice(2);
  if (!source || !target) throw new Error("Usage: runtime-deps.mjs SOURCE_NODE_MODULES TARGET_NODE_MODULES");
  console.log(`Packed ${packRuntimeDependencies(source, target)} locked runtime-tooling package directories`);
}
