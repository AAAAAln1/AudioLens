import { describe, expect, it } from "vitest";
import { assetType, validateAssets, validateReferences } from "../../scripts/portable-files";

const files = ["index", "vendor-vue", "ffmpeg.worker", "measure.worker", "visual.worker", "process.worker"].map(
  (name) => `assets/${name}-abcd.js`,
);
files.push("assets/index-abcd.css", "assets/ffmpeg-core-abcd.wasm");

describe("便携版离线组件", () => {
  it("仅提供清单内的内置视频", () => {
    expect(assetType("samples/audiolens-promo.mp4")).toBe("video/mp4");
    expect(assetType("samples/other.mp4")).toBeUndefined();
  });
  it.each([
    ["samples/melodic-dubstep.mp4", "video/mp4"],
    ["samples/melodic-dubstep.mp3", "audio/mpeg"],
    ["samples/melodic-dubstep.probe.json", "application/json"],
    ["samples/melodic-dubstep.poster.jpg", "image/jpeg"],
    ["native-console.html", "text/html"],
    ["assets/midnight-B9JU-RHM.png", "image/png"],
    ["assets/NativeConsole-test.css", "text/css"],
    ["showcase/06-live-console.png", "image/png"],
    ["showcase/07-live-advanced.png", "image/png"],
    ["showcase/08-live-noise.png", "image/png"],
    ["THIRD_PARTY_NOTICES.md", "text/plain"],
    ["licenses/GPL-2.0.txt", "text/plain"],
  ] as const)("为便携包资源 %s 提供正确类型", (path, mime) => {
    expect(assetType(path)?.split(";")[0]).toBe(mime);
  });
  it.each(["samples/personal.mp3", "showcase/other.png", "config.json", "other.html", "LICENSE.txt", "constructor"])(
    "拒绝清单以外的文件 %s",
    (path) => expect(assetType(path)).toBeUndefined(),
  );
  it("包含全部浏览器组件，内核使用 WASM 类型", () => {
    expect(() => validateAssets(files)).not.toThrow();
    expect(assetType(files.at(-1)!)).toBe("application/wasm");
  });
  it.each(files)("缺少 %s 时阻断打包", (name) => {
    expect(() => validateAssets(files.filter((file) => file !== name))).toThrow();
  });
  it.each(['<img src="./showcase/new.png">', 'const demo="samples/new.mp4"', '<a href="./other.html">'])(
    "阻止发布引用漏包文件的页面或脚本 %s",
    (text) => expect(() => validateReferences("index.html", text, new Set(files))).toThrow("未打包资源"),
  );
  it("拒绝混入第二份过期内核", () => {
    expect(() => validateAssets([...files, "assets/ffmpeg-core-old.wasm"])).toThrow();
  });
  it.each(["files.json", "node.exe", "server.mjs", "assets/../server.js", "assets/nested/index.js"])(
    "不提供 %s",
    (name) => {
      expect(assetType(name)).toBeUndefined();
    },
  );
});
