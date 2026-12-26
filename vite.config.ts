import { readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import vue from "@vitejs/plugin-vue";
import { localAgentPlugin } from "./scripts/agent-local";

const thirdPartyLicenses: Plugin = {
  name: "audiolens-third-party-licenses",
  apply: "build",
  generateBundle() {
    // 按原始字节输出，保留声明中指向 GPL 全文的相对路径。
    for (const fileName of ["THIRD_PARTY_NOTICES.md", "licenses/GPL-2.0.txt"]) {
      const source = readFileSync(new URL(fileName, import.meta.url));
      this.emitFile({ type: "asset", fileName, source });
    }
  },
};

/**
 * Vite 构建配置。
 * - base 固定为 "./"，保证静态部署可用。
 * - 产品构建输出到 dist-product；常规构建输出到 dist。
 * - 运行时固定使用产品处理链，不再区分竞赛/产品模式。
 */
export default defineConfig(({ mode }) => {
  const isProduct = mode === "product";
  return {
    base: "./",
    // 自动化预览隔离本机订阅，避免回归测试读取或覆盖开发者的凭据。
    plugins: [vue(), localAgentPlugin(process.env.PLAYWRIGHT_TEST ? { modelStore: null } : {}), thirdPartyLicenses],
    // 保留内核相对地址，只有创建视频 Worker 后才请求本地 WASM。
    optimizeDeps: { exclude: ["@ffmpeg/core"] },
    worker: { format: "es" },
    build: {
      target: "es2022",
      sourcemap: false,
      cssCodeSplit: true,
      outDir: isProduct ? "dist-product" : "dist",
      // 场景图在脚本和样式中共用同一缓存资源，避免重复嵌入。
      assetsInlineLimit: (name, content) => !name.endsWith(".wasm") && content.length < 4096,
      rollupOptions: {
        output: {
          manualChunks: (id) => {
            if (id.includes("node_modules/vue")) {
              return "vendor-vue";
            }
            return undefined;
          },
        },
      },
    },
  };
});
