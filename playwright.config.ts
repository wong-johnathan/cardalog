import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "tests/browser",
  forbidOnly: true,
  retries: 0,
  workers: 2,
  use: {
    baseURL: process.env.TEST_BASE_URL ?? "http://127.0.0.1:3000",
    launchOptions: process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {},
  },
});
