import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { bundlePaths, sampleAssetPath, sampleAudioAssetPath } from "../src/core/audio/samples";
import liveDsp from "../config/live-dsp.json";
import legacyDsp from "../config/live-legacy-dsp.json";

const coreHash = "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7";
const demo = sampleAssetPath("promo");
const melodic = sampleAssetPath("melodic");
const bundle = bundlePaths(melodic);
// 清单和服务共用精确路径，避免扩展名相同的其他文件被打包或公开。
const publicFiles = new Map([
  [demo, "video/mp4"],
  [melodic, "video/mp4"],
  [sampleAudioAssetPath("melodic"), "audio/mpeg"],
  [bundle.probe, "application/json"],
  [bundle.poster, "image/jpeg"],
  ["native-console.html", "text/html; charset=utf-8"],
  ["showcase/06-live-console.png", "image/png"],
  ["showcase/07-live-advanced.png", "image/png"],
  ["showcase/08-live-noise.png", "image/png"],
  ["THIRD_PARTY_NOTICES.md", "text/plain; charset=utf-8"],
  ["licenses/GPL-2.0.txt", "text/plain; charset=utf-8"],
]);
const types: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
  png: "image/png",
};

export function assetType(name: string) {
  if (publicFiles.has(name)) return publicFiles.get(name);
  const extension = /^assets\/[\w.-]+\.(js|css|wasm|png)$/.exec(name)?.[1];
  return extension ? types[extension] : undefined;
}

export function digest(data: Buffer | string) {
  return createHash("sha256").update(data).digest("hex");
}

export function validateAssets(names: string[]) {
  for (const [prefix, ext] of [
    ["index", "js"],
    ["vendor-vue", "js"],
    ["ffmpeg.worker", "js"],
    ["process.worker", "js"],
    ["measure.worker", "js"],
    ["visual.worker", "js"],
    ["index", "css"],
    ["ffmpeg-core", "wasm"],
  ] as const) {
    const matching = names.filter(
      (name) => name.startsWith(`assets/${prefix}-`) && name.endsWith(`.${ext}`) && assetType(name),
    );
    if (matching.length !== 1) throw new Error(`缺少或重复的组件 ${prefix}`);
  }
}

export function validateReferences(source: string, text: string, files: ReadonlySet<string>) {
  const paths =
    /["'`](?:\.?\/)?((?:samples|showcase|licenses|assets)\/[\w.-]+\.[\w]+|[\w.-]+\.html)(?:[?#][^"'`]*)?["'`]/g;
  for (const [, path] of text.matchAll(paths)) {
    if (path && !files.has(path)) throw new Error(`${source} 引用了未打包资源 ${path}`);
  }
}

// 只收录指定样片与构建产物，不遍历用户媒体或模型配置。
export function inventory(root: string) {
  const assets = readdirSync(join(root, "assets"))
    .map((name) => `assets/${name}`)
    .sort();
  validateAssets(assets);
  // 首页由本机中间件注入会话信息，不能通过普通静态文件路径返回。
  const names = new Set(["index.html", ...publicFiles.keys(), ...assets]);
  const entries = [...names].map((name) => {
    if (name !== "index.html" && !assetType(name)) throw new Error(`未知资源 ${name}`);
    const data = readFileSync(join(root, name));
    if (name.endsWith(".html") || name.endsWith(".js")) validateReferences(name, data.toString("utf8"), names);
    const sha = digest(data);
    if (name === demo && sha !== "29361a2dcaace67459e039836b076fef552fb3a0a8f8c39bde37d20adadcb351") {
      throw new Error("内置视频样片与指定原片不符");
    }
    const expected = /^assets\/audiolens_live-[\w-]+\.wasm$/.test(name)
      ? liveDsp.sha256
      : /^assets\/audiolens_v2_legacy-[\w-]+\.wasm$/.test(name)
        ? legacyDsp.sha256
        : coreHash;
    if (!data.length || (name.endsWith(".wasm") && sha !== expected)) throw new Error(`组件损坏 ${name}`);
    return [name, sha] as const;
  });
  return Object.fromEntries(entries);
}
