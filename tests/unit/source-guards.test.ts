/**
 * 源码硬约束守卫：单文件 ≤500 行、禁止 any 与类型/规则抑制注释。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC_ROOT = fileURLToPath(new URL("../../src", import.meta.url));
const MAX_LINES = 500;
const FORBIDDEN_TOKENS: readonly { token: string; pattern: RegExp }[] = [
  { token: "@ts-ignore", pattern: /@ts-ignore/ },
  { token: "@ts-expect-error", pattern: /@ts-expect-error/ },
  { token: "eslint-disable", pattern: /eslint-disable/ },
  { token: "as any", pattern: /\bas\s+any\b/ },
  { token: ": any", pattern: /:\s*any\b/ },
  { token: "<any>", pattern: /<any>/ },
  { token: "any[]", pattern: /\bany\s*\[\]/ },
];

/**
 * 递归收集源码文件。
 *
 * @param directory 目录
 * @returns 文件路径
 */
function collectSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
      continue;
    }
    if (entry.name.endsWith(".ts") || entry.name.endsWith(".vue")) {
      files.push(fullPath);
    }
  }
  return files;
}

/**
 * 统计逻辑行数（忽略末尾换行）。
 *
 * @param content 文件内容
 * @returns 行数
 */
function logicalLineCount(content: string): number {
  return content.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;
}

const sourceFiles = collectSourceFiles(SRC_ROOT);

describe("源码硬约束", () => {
  it("存在可检查的源码文件", () => {
    expect(sourceFiles.length).toBeGreaterThan(50);
  });

  it("全部 .ts/.vue 单文件 ≤500 行", () => {
    const violations = sourceFiles
      .map((file) => ({ file: path.relative(SRC_ROOT, file), lines: logicalLineCount(fs.readFileSync(file, "utf8")) }))
      .filter((entry) => entry.lines > MAX_LINES);
    expect(violations).toEqual([]);
  });

  it("不含 any、@ts-ignore、@ts-expect-error 或 eslint-disable", () => {
    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = fs.readFileSync(file, "utf8");
      for (const { token, pattern } of FORBIDDEN_TOKENS) {
        if (pattern.test(content)) {
          violations.push(`${path.relative(SRC_ROOT, file)} 含 ${token}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
