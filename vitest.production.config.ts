import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/production/**/*.test.ts"],
    allowOnly: false,
    passWithNoTests: false,
    maxWorkers: 1,
    testTimeout: 30000,
  },
});
