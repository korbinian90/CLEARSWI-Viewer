import { defineConfig } from "@playwright/test";

// Runs the built single file from file://, as users open it. The installed
// Chrome is used, so no browser is downloaded; PW_CHANNEL=msedge selects Edge.
export default defineConfig({
  testDir: "e2e",
  outputDir: "e2e-results",
  fullyParallel: true,
  // Without a GPU the first frames are drawn in software.
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: !!process.env.CI,
  reporter: "list",
  use: {
    channel: process.env.PW_CHANNEL ?? "chrome",
    viewport: { width: 1280, height: 800 },
    launchOptions: { args: ["--enable-unsafe-swiftshader"] },
    trace: "retain-on-failure",
  },
});
