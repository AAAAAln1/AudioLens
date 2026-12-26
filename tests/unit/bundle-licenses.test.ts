import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Plugin } from "vite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import viteConfig from "../../vite.config";

const materials = ["THIRD_PARTY_NOTICES.md", "licenses/GPL-2.0.txt"];
let target: string;

function scan() {
  return spawnSync(process.execPath, ["scripts/check-bundle.mjs", target], { encoding: "utf8" });
}

describe("第三方许可材料", () => {
  beforeEach(() => {
    target = fs.mkdtempSync(path.join(os.tmpdir(), "audiolens-licenses-"));
    fs.mkdirSync(path.join(target, "licenses"));
    for (const name of materials) fs.copyFileSync(name, path.join(target, name));
  });

  afterEach(() => fs.rmSync(target, { recursive: true, force: true }));

  it.each(["production", "product"])("%s 模式按原路径逐字节输出两份材料", async (mode) => {
    const config = await viteConfig({ command: "build", mode });
    const plugin = config.plugins?.find(
      (item): item is Plugin => !!item && "name" in item && item.name === "audiolens-third-party-licenses",
    );
    expect(plugin).toMatchObject({ apply: "build" });
    if (typeof plugin?.generateBundle !== "function") throw new Error("缺少许可输出钩子");
    // 只模拟 Rollup 的资源收集，不启动构建。
    const emitFile = vi.fn();
    await Reflect.apply(plugin.generateBundle, { emitFile }, []);
    expect(emitFile.mock.calls).toEqual(
      materials.map((fileName) => [{ type: "asset", fileName, source: fs.readFileSync(fileName) }]),
    );
  });

  it("首屏预算累计模块预加载，去重链接并排除按需脚本", () => {
    const assets = path.join(target, "assets");
    fs.mkdirSync(assets);
    fs.writeFileSync(path.join(assets, "entry.js"), "a".repeat(490000));
    fs.writeFileSync(path.join(assets, "lazy.js"), "b".repeat(120000));
    fs.writeFileSync(path.join(assets, "main.css"), "body{}");
    const entry = '<script src="./assets/entry.js"></script><link href="./assets/main.css">';
    const html = path.join(target, "index.html");
    fs.writeFileSync(html, `${entry}<link rel="modulepreload" href="./assets/entry.js">`);
    expect(scan().status).toBe(0);
    fs.appendFileSync(html, '<link rel="modulepreload" href="./assets/lazy.js">');
    expect(scan().stderr).toContain("首屏 js 缺失或超出预算");
    fs.writeFileSync(path.join(assets, "entry.js"), "a".repeat(500001));
    fs.writeFileSync(path.join(assets, "main.css"), "a".repeat(350001));
    const { stderr } = scan();
    expect(stderr).toContain("entry.js 超过 500000");
    expect(stderr).toContain("首屏 css 缺失或超出预算");
  });

  it("接受两份原件", () => {
    const result = scan();
    expect(result.status, result.stderr).toBe(0);
  });

  it.each(["vue", "ws"])("保留 %s 安装包中的版本及完整版权声明", (name) => {
    const dir = path.join("node_modules", name);
    const { version } = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
    const text = fs.readFileSync(materials[0]!, "utf8").replaceAll("\r\n", "\n");
    expect(text).toContain(`${name}@${version}`);
    expect(text).toContain(fs.readFileSync(path.join(dir, "LICENSE"), "utf8").replaceAll("\r\n", "\n").trim());
  });

  it.each(materials)("拒绝缺失的 %s", (name) => {
    fs.unlinkSync(path.join(target, name));
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name}: 缺少许可材料`);
  });

  it.each(materials)("拒绝仅多一个字节的 %s", (name) => {
    fs.appendFileSync(path.join(target, name), " ");
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${name}: 许可材料 SHA-256 不符`);
  });

  it("同名副本、其他许可文件和脚本仍受扫描，内核仍校验摘要", () => {
    fs.copyFileSync(materials[0]!, path.join(target, "licenses/THIRD_PARTY_NOTICES.md"));
    fs.writeFileSync(path.join(target, "licenses/extra.txt"), "https://example.com");
    fs.writeFileSync(path.join(target, "app.js"), "eval('1')");
    fs.writeFileSync(path.join(target, "ffmpeg-core-fake.wasm"), "invalid");
    const result = scan();
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/THIRD_PARTY_NOTICES\.md:\d+: 外部链接/);
    expect(result.stderr).toContain("extra.txt:1: 外部链接");
    expect(result.stderr).toContain("app.js:1: eval(");
    expect(result.stderr).toContain("FFmpeg 内核与锁定版本不符");
  });
});
