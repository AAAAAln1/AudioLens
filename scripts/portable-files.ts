import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { sampleAssetPath } from "../src/core/audio/samples";
import liveDsp from "../config/live-dsp.json";
import legacyDsp from "../config/live-legacy-dsp.json";

const coreHash = "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7";
const demo = sampleAssetPath("promo");
const required = ["index.html", "THIRD_PARTY_NOTICES.md", "licenses/GPL-2.0.txt", demo];
const types: Record<string, string> = {
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  wasm: "application/wasm",
};

export function assetType(name: string) {
  if (name === demo) return "video/mp4";
  const extension = /^assets\/[\w.-]+\.(js|css|wasm)$/.exec(name)?.[1];
  return extension ? types[extension] : undefined;
}

export function digest(data: Buffer | string) {
  return createHash("sha256").update(data).digest("hex");
}

export function validateAssets(names: string[]) {
  for (const prefix of [
    "index",
    "vendor-vue",
    "ffmpeg.worker",
    "process.worker",
    "measure.worker",
    "visual.worker",
    "style",
    "ffmpeg-core",
  ]) {
    const ext = prefix === "style" ? "css" : prefix === "ffmpeg-core" ? "wasm" : "js";
    const matching = names.filter(
      (name) => name.startsWith(`assets/${prefix}-`) && name.endsWith(`.${ext}`) && assetType(name),
    );
    if (matching.length !== 1) throw new Error(`缺少或重复的组件 ${prefix}`);
  }
}

// 只收录指定样片与构建产物，不遍历用户媒体或模型配置。
export function inventory(root: string) {
  const assets = readdirSync(join(root, "assets"))
    .map((name) => `assets/${name}`)
    .sort();
  validateAssets(assets);
  const entries = [...required, ...assets].map((name) => {
    if (!required.includes(name) && !assetType(name)) throw new Error(`未知资源 ${name}`);
    const data = readFileSync(join(root, name));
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
