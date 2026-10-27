import { defineConfig } from "vitest/config";

// Dedicated config for the real-server auth browser proof
// (tests/auth-browser/auth-csrf-real.test.ts). Run via scripts/run-auth-browser.mjs,
// which provides the disposable PostgreSQL (TEST_DATABASE_URL) and takes the
// exclusive suite gate + quiet window. Not part of the unit/db/browser suites.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/auth-browser/**/*.test.ts"],
    passWithNoTests: false,
    maxWorkers: 1,
    testTimeout: 90_000,
    hookTimeout: 180_000,
  },
});
