import { describe, expect, it } from "vitest";
import { assetType, validateAssets } from "../../scripts/portable-files";

const files = ["index", "vendor-vue", "ffmpeg.worker", "measure.worker", "visual.worker", "process.worker"].map(
  (name) => `assets/${name}-abcd.js`,
);
files.push("assets/style-abcd.css", "assets/ffmpeg-core-abcd.wasm");

describe("便携版离线组件", () => {
  it("仅提供清单内的内置视频", () => {
    expect(assetType("samples/audiolens-promo.mp4")).toBe("video/mp4");
    expect(assetType("samples/other.mp4")).toBeUndefined();
  });
  it("包含全部浏览器组件，内核使用 WASM 类型", () => {
    expect(() => validateAssets(files)).not.toThrow();
    expect(assetType(files.at(-1)!)).toBe("application/wasm");
  });
  it.each(files)("缺少 %s 时阻断打包", (name) => {
    expect(() => validateAssets(files.filter((file) => file !== name))).toThrow();
  });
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
