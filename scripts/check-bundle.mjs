/**
 * 构建产物扫描。
 *
 * 用法：node scripts/check-bundle.mjs [dist]
 * 失败时输出文件路径与匹配行，退出码 1。
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { stripNonNetworkUrls } from "./lib/non-network-urls.mjs";

const target = path.resolve(process.argv[2] ?? "dist");

const patterns = [
  { regex: /https?:\/\//, label: "外部链接" },
  { regex: /\beval\s*\(/, label: "eval(" },
  { regex: /\bnew\s+Function\s*\(/, label: "new Function(" },
  { regex: /\bdebugger\b/, label: "debugger" },
  { regex: /console\.log\s*\(/, label: "console.log" },
  { regex: /sourceMappingURL/, label: "sourceMappingURL" },
  { regex: /@ts-ignore/, label: "@ts-ignore" },
  { regex: /eslint-disable/, label: "eslint-disable" },
];

/**
 * 递归列出文件。
 *
 * @param directory 目录
 * @returns 文件路径
 */
function listFiles(directory) {
  const output = [];
  const stack = [directory];
  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        output.push(full);
      }
    }
  }
  return output;
}

if (!fs.existsSync(target)) {
  process.stderr.write(`[bundle] 目录不存在：${target}\n`);
  process.exit(1);
}

const hits = [];
// 仅允许两个精确相对路径以固定摘要替代文本扫描，不从工作区动态计算基准。
const pendingLicenses = new Map([
  ["THIRD_PARTY_NOTICES.md", "258eab9b2fd3ba79788411f216d0f71027f592b7da6b212caabb7e704b6124a3"],
  ["licenses/GPL-2.0.txt", "8177f97513213526df2cf6184d8ff986c675afb514d4e68a404010521b880643"],
]);
const files = listFiles(target);
for (const file of files) {
  const relative = path.relative(target, file).split(path.sep).join("/");
  const expected = pendingLicenses.get(relative);
  if (expected) {
    pendingLicenses.delete(relative);
    if (createHash("sha256").update(fs.readFileSync(file)).digest("hex") !== expected) {
      hits.push(`${relative}: 许可材料 SHA-256 不符`);
    }
    continue;
  }
  if (/^ffmpeg-core-[\w-]+\.wasm$/.test(path.basename(file))) {
    // @ffmpeg/core 0.12.10 内嵌 XML 命名空间与编解码器提示，按整个二进制逐字节核验。
    const digest = createHash("sha256").update(fs.readFileSync(file)).digest("hex");
    if (digest !== "9f57947a5bd530d8f00c5b3f2cb2a3492faa7e5d823315342d6a8656d0a6b7b7") {
      hits.push(`${path.relative(process.cwd(), file)}: FFmpeg 内核与锁定版本不符`);
    }
    continue;
  }
  const text = fs.readFileSync(file, "utf8");
  const lines = text.split(/\r?\n/);
  lines.forEach((line, index) => {
    for (const pattern of patterns) {
      const candidate = pattern.label === "外部链接" ? stripNonNetworkUrls(line) : line;
      if (pattern.regex.test(candidate)) {
        hits.push(`${path.relative(process.cwd(), file)}:${index + 1}: ${pattern.label}`);
      }
    }
  });
}

for (const missing of pendingLicenses.keys()) {
  hits.push(`${missing}: 缺少许可材料`);
}

if (hits.length > 0) {
  for (const hit of hits) {
    process.stderr.write(`[bundle] FAIL: ${hit}\n`);
  }
  process.stderr.write(`[bundle] 共 ${hits.length} 处违规。\n`);
  process.exit(1);
}

process.stdout.write(`[bundle] 扫描通过：${files.length} 个文件。\n`);
