import { defineConfig, devices } from "@playwright/test";
export default defineConfig({
  testDir: "./e2e",
  fullyParallel: false,
  workers: 1,
  timeout: 60000,
  use: {
    baseURL: process.env.NOVA_TEST_ORIGIN || "http://127.0.0.1:3100",
    trace: "off",
  },
  projects: [
    {
      name: "chrome-cast",
      testMatch: "cast.spec.ts",
      use: { ...devices["Desktop Chrome"], channel: "chrome" },
    },
    {
      name: "chromium",
      testIgnore: "cast.spec.ts",
      use: { ...devices["Desktop Chrome"] },
    },
    {
      name: "webkit-phone",
      testIgnore: "cast.spec.ts",
      use: { ...devices["iPhone 13"] },
    },
  ],
  webServer: process.env.NOVA_EXTERNAL_SERVER
    ? undefined
    : {
        command:
          "PORT=3100 NOVA_CAST_APP_ID=1234ABCD NOVA_COMMANDS_PER_MINUTE=1000 NOVA_REQUESTS_PER_MINUTE=1000 NOVA_CREATE_PER_MINUTE=1000 NOVA_CLAIM_PER_MINUTE=1000 node script/run.mjs",
        url: "http://127.0.0.1:3100",
        reuseExistingServer: false,
        timeout: 120000,
        gracefulShutdown: { signal: "SIGTERM", timeout: 10000 },
      },
});
