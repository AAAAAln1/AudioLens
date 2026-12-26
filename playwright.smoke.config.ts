import { defineConfig, devices } from "@playwright/test";
import base from "./playwright.config";

// 复用 dist 预览和单 worker 设置，常规 E2E 无需安装 Edge。
export default defineConfig({
  ...base,
  testMatch: "**/no-network.spec.ts",
  forbidOnly: true,
  reporter: "list",
  use: { ...base.use, serviceWorkers: "block" },
  projects: [
    { name: "chromium", use: devices["Desktop Chrome"] },
    { name: "edge", use: { ...devices["Desktop Edge"], channel: "msedge" } },
  ],
});
