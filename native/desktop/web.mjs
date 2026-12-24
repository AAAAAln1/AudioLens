import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { build } from "vite";

// 使用项目原有 product 配置。测试期间禁用本机模型存储，独立输出以免覆盖发行目录。
export async function buildWeb() {
  const target = join(import.meta.dirname, "target");
  const outDir = await mkdtemp(join(target, "product-"));
  const previous = process.env.PLAYWRIGHT_TEST;
  process.env.PLAYWRIGHT_TEST = "1";
  try {
    const { default: config } = await import("../../vite.config.ts");
    const mode = "product";
    const original = config({ mode, command: "build" });
    await build({
      ...original,
      root: join(import.meta.dirname, "../.."),
      mode,
      configFile: false,
      cacheDir: join(target, "vite"),
      logLevel: "warn",
      build: { ...original.build, outDir, emptyOutDir: false },
    });
    return outDir;
  } finally {
    if (previous === undefined) delete process.env.PLAYWRIGHT_TEST;
    else process.env.PLAYWRIGHT_TEST = previous;
  }
}
