import { existsSync } from "node:fs";
import { defineConfig } from "@playwright/test";
// These integration specs import scripts from the separate Swift application.
const nativeSpecs = [
  "browser-adapters",
  "media-adapters",
  "spotify-adapters",
  "workspace-widget",
];
export default defineConfig({
  testDir: "./e2e",
  testIgnore: existsSync("../Sources/LensNextApp")
    ? []
    : nativeSpecs.map((name) => `**/${name}.spec.ts`),
  fullyParallel: true,
  timeout: 30000,
  expect: { timeout: 15000 },
  workers: 4,
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    { name: "webkit", use: { browserName: "webkit" } },
  ],
  use: {
    baseURL: "http://127.0.0.1:4178",
    viewport: { width: 1280, height: 800 },
  },
  webServer: {
    command: "node serve.mjs",
    url: "http://127.0.0.1:4178",
    reuseExistingServer: true,
  },
  reporter: "list",
});
