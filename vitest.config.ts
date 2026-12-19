import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vitest/config";

/**
 * 单元测试配置：默认 Node 环境，覆盖率报告输出到 coverage/。
 * Vue 组件测试在文件头使用 `// @vitest-environment jsdom` 切换到 jsdom。
 */
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: "node",
    setupFiles: ["tests/unit/setup.ts"],
    include: ["tests/unit/**/*.test.ts"],
    testTimeout: 120000,
    hookTimeout: 120000,
    coverage: {
      provider: "v8",
      reporter: ["text", "json-summary", "lcov"],
      reportsDirectory: "coverage",
      all: true,
      include: ["src/**/*.ts", "src/**/*.vue"],
      exclude: ["src/main.ts", "src/**/*.d.ts", "src/**/*.test.ts"],
    },
  },
});
