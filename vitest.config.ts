import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
    passWithNoTests: false,
    maxWorkers: 2,
    coverage: {
      provider: "v8",
      // Include unimported production files; this is a measured baseline, not
      // an approved percentage policy. No production-path exclusions.
      include: ["app/**/*.{ts,tsx}", "src/**/*.{ts,tsx}", "ops/**/*.{ts,tsx}"],
      exclude: ["src/server/generated/**"],
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "coverage",
    },
  },
});
