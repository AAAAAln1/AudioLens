/**
 * 界面文案集中化：.vue 组件中不得出现非注释的中文硬编码。
 *
 * 约定见 src/ui/i18n/zh-CN.ts 文件头：全部界面文案集中在该文件，
 * 组件只允许通过 t() 读取。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = fileURLToPath(new URL("../../../src", import.meta.url));
const CJK_PATTERN = /[\u4e00-\u9fff]/;

/**
 * 递归收集 .vue 文件。
 *
 * @param directory 目录
 * @returns 文件路径
 */
function collectVueFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectVueFiles(fullPath));
      continue;
    }
    if (entry.name.endsWith(".vue")) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * 去掉 HTML、块与行注释，保留字符串与模板文本。
 *
 * @param source 源码
 * @returns 去注释文本
 */
function stripComments(source: string): string {
  return source
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

describe("组件文案集中化", () => {
  it(".vue 不含非注释中文硬编码", () => {
    const offenders: string[] = [];
    for (const file of collectVueFiles(SRC_ROOT)) {
      const lines = stripComments(fs.readFileSync(file, "utf8")).split(/\r?\n/);
      lines.forEach((line, index) => {
        if (CJK_PATTERN.test(line)) {
          offenders.push(`${path.relative(SRC_ROOT, file)}:${index + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });
});
