import { defineConfig, devices } from "@playwright/test";

/**
 * 产品 Profile 端到端测试配置：构建产物 dist-product 预览。
 */
export default defineConfig({
  testDir: "tests/e2e-product",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 180000,
  expect: { timeout: 15000 },
  reporter: [["list"], ["json", { outputFile: "artifacts/test/product-e2e.json" }]],
  use: {
    baseURL: "http://127.0.0.1:4174",
    trace: "off",
    video: "off",
    screenshot: "off",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 720 },
      },
    },
  ],
  webServer: {
    command: "npm.cmd run preview:product",
    env: { PLAYWRIGHT_TEST: "1" },
    url: "http://127.0.0.1:4174",
    reuseExistingServer: false,
    timeout: 120000,
  },
});
