import { defineConfig } from "vitest/config";

const suite = process.env.CARDALOG_TEST_SUITE;
if (suite !== "db" && suite !== "load") throw new Error("Explicit db or load suite required");
export default defineConfig({
  test: {
    environment: "node",
    include: [`tests/${suite}/**/*.test.ts`],
    passWithNoTests: false,
    // Serialize files on small/shared runners. Concurrency/race tests still
    // drive their actual independent connections/processes inside each test.
    maxWorkers: 1,
    testTimeout: 30000,
    env: suite === "db" ? { CARDALOG_TRUSTED_ORIGIN: "https://cardalog.test" } : {},
  },
});
