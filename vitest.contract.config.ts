import { defineConfig } from "vitest/config";

/**
 * LLM 契约测试配置：独立于单元测试，不收集覆盖率。
 */
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/contract/**/*.test.ts"],
    testTimeout: 120000,
    hookTimeout: 120000,
  },
});
