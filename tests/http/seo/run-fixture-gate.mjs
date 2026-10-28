import { withSuiteGate, waitForQuietWindow } from "../../../scripts/run-suite.mjs";
import { runChild } from "../../../scripts/run-child.mjs";

let code = 2;
try {
  code = await withSuiteGate(async () => {
    await waitForQuietWindow();
    return runChild("node_modules/.bin/tsx", ["tests/http/seo/run-fixture-ssr.ts"], {
      ...process.env,
      CHROMIUM_EXECUTABLE_PATH: process.env.CHROMIUM_EXECUTABLE_PATH ?? "/opt/data/.cache/ms-playwright/chromium-1243/chrome-linux64/chrome",
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --conditions=react-server`.trim(),
    });
  });
} catch (error) {
  console.error("BLOCKED:", error instanceof Error ? error.message : error);
}
process.exit(code);
