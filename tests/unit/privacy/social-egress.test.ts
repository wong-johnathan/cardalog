import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import ts from "typescript";
import { expect, test } from "vitest";

// Closed B6 capability inventory, NOT a JS sandbox or a delivered exporter.
// New imports/egress require explicit review, including dependencies shared
// with auth/kernel. Generated Prisma and its adapter are trusted DB boundaries.
const roots = [
  "app/api/messages/enquire/route.ts", "app/api/messages/send/route.ts",
  "app/api/messages/read/route.ts", "app/api/messages/thread/route.ts",
  "app/api/messages/threads/route.ts", "app/api/reports/route.ts",
  "app/api/moderation/act/route.ts", "app/api/reviews/route.ts", "app/api/references/route.ts",
];
const localInventory = new Set([
  ...roots, "src/server/messages/runtime.ts", "src/server/messages/http.ts", "src/server/messages/service.ts",
  "src/server/moderation/runtime.ts", "src/server/moderation/http.ts", "src/server/moderation/service.ts",
  "src/server/trust/runtime.ts", "src/server/trust/http.ts", "src/server/trust/service.ts",
  "src/server/http/same-origin.ts",
  "src/server/auth/cookie.ts", "src/server/auth/token.ts", "src/server/transactions/kernel.ts",
  "src/server/transactions/locks.ts", "src/contracts/common.ts", "src/contracts/social.ts",
  "src/contracts/domain/mutations.ts",
]);
const externalInventory = new Set(["server-only", "zod", "node:crypto", "node:timers/promises", "@prisma/adapter-pg"]);
const forbidden = new Set(["fetch", "WebSocket", "XMLHttpRequest", "sendBeacon", "eval", "Function", "require", "globalThis", "global", "process", "console"]);

function violations(source: string, file: string) {
  const errors: string[] = [];
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const visit = (node: ts.Node) => {
    // Explicit DB and authenticated-origin configuration are the only
    // environment accesses in this closed graph.
    if (ts.isPropertyAccessExpression(node)
      && ["process.env.DATABASE_URL", "process.env.CARDALOG_TRUSTED_ORIGIN"].includes(node.getText(ast))) return;
    if (ts.isIdentifier(node) && forbidden.has(node.text)) errors.push(node.text);
    if (node.kind === ts.SyntaxKind.ImportKeyword) errors.push("dynamic import");
    ts.forEachChild(node, visit);
  };
  visit(ast);
  return { ast, errors };
}

test("B6 has no export/AI/network/file/log sink outside its explicit DB and response boundary", () => {
  const visited = new Set<string>();
  const walk = (file: string) => {
    expect(localInventory.has(file), `unreviewed dependency: ${file}`).toBe(true);
    if (visited.has(file)) return;
    visited.add(file);
    const { ast, errors } = violations(readFileSync(file, "utf8"), file);
    expect(errors, file).toEqual([]);
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
      const specifier = statement.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) continue;
      const name = specifier.text;
      if (!name.startsWith(".") && !name.startsWith("@/")) {
        expect(externalInventory.has(name), `unreviewed external sink: ${name}`).toBe(true);
      } else {
        const path = name.startsWith("@/") ? resolve("src", name.slice(2)) : resolve(dirname(file), name);
        // Exempt only the actual generated DB client, not lookalike paths
        // containing its name (which could otherwise hide a new sink).
        if (relative(process.cwd(), path) === "src/server/generated/prisma/client") continue;
        walk(`${relative(process.cwd(), path)}.ts`);
      }
    }
  };
  roots.forEach(walk);
  expect([...visited].sort()).toEqual([...localInventory].sort());
});

test.each([
  "fetch(secret)", "globalThis['fetch'](secret)", "new WebSocket(secret)",
  "import('openai')", "require('node:fs')", "console.log(secret)",
  "process.stdout.write(secret)", "eval(secret)",
])("closed-boundary detector rejects an attempted bypass: %s", (source) => {
  expect(violations(source, "attempt.ts").errors.length).toBeGreaterThan(0);
});
