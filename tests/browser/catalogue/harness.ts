import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";

const require = createRequire(import.meta.url);
const { build } = require(createRequire(require.resolve("tsx")).resolve("esbuild")) as {
  build: (options: unknown) => Promise<{ outputFiles: { text: string }[] }>;
};

// Bundle an isolated component harness (no dev server) and serve it through an
// intercepted route, mirroring the F0 shell fixture so browser specs run under
// the quiet-window gate without a foreign `next dev` process.
export async function mountHarness(page: Page, harness: "catalogue" | "insights", route = "__catalogue_fixture") {
  const result = await build({
    entryPoints: [`tests/browser/catalogue/${harness}-harness.tsx`],
    bundle: true,
    write: false,
    outfile: "catalogue-fixture.js",
    platform: "browser",
    jsx: "automatic",
    alias: {
      "next/navigation": path.resolve("tests/browser/shell/router-fixture.tsx"),
      "next/link": path.resolve("tests/browser/shell/router-fixture.tsx"),
    },
    define: { "process.env.NODE_ENV": '"production"' },

  });
  const bundle = result.outputFiles.find((file: { text: string; path?: string }) => file.path?.endsWith(".js"))!.text;
  const css = result.outputFiles.find((file: { text: string; path?: string }) => file.path?.endsWith(".css"))?.text ?? "";
  await page.route(`**/${route}`, (handler) =>
    handler.fulfill({
      contentType: "text/html",
      body: `<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>Catalogue component fixture</title><style>${readFileSync("app/globals.css", "utf8")}\n${css}</style></head><body><div id="fixture"></div><script>${bundle.replaceAll("</script", "<\\/script")}</script></body></html>`,
    }),
  );
  await page.goto(`/${route}`);
}
