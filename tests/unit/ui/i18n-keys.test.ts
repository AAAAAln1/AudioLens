/**
 * i18n 键一致性：源码中所有字面量 t("key") 必须在字典中存在。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PIPELINE_STAGES } from "../../../src/app/pipeline-state";
import { MESSAGE_KEYS } from "../../../src/core/diagnose/messageKeys";
import type { DiagnosisSeverity } from "../../../src/core/diagnose/types";
import { BUILT_IN_PRESETS } from "../../../src/core/params/builtin-presets";
import { PARAM_MODULES } from "../../../src/core/params/schema/index";
import type { ParamSource } from "../../../src/core/params/types";
import type { MetricStatus } from "../../../src/core/verify/types";
import type { VisualizationViewMode } from "../../../src/core/visual/types";
import { hasMessage, messages, t } from "../../../src/ui/i18n/zh-CN";
import { listModuleGroups } from "../../../src/ui/params/module-groups";

const SRC_ROOT = fileURLToPath(new URL("../../../src", import.meta.url));
const KEY_PATTERN = /\bt\(\s*["']([^"'`$]+)["']/g;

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

describe("i18n 键一致性", () => {
  it("源码中的字面量文案键全部存在", () => {
    const missing: string[] = [];
    for (const file of collectSourceFiles(SRC_ROOT)) {
      const content = fs.readFileSync(file, "utf8");
      for (const match of content.matchAll(KEY_PATTERN)) {
        const key = match[1] ?? "";
        if (!hasMessage(key)) {
          missing.push(`${path.relative(SRC_ROOT, file)} → ${key}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it("未知键回退到 fallback 或键本身", () => {
    expect(t("__missing__.key", "回退")).toBe("回退");
    expect(t("__missing__.key")).toBe("__missing__.key");
  });

  it("字典值非空且不含未替换的占位符残留", () => {
    const catalog = messages();
    const emptyKeys = Object.entries(catalog)
      .filter(([, value]) => value.trim().length === 0)
      .map(([key]) => key);
    expect(emptyKeys).toEqual([]);
    for (const [key, value] of Object.entries(catalog)) {
      const open = (value.match(/\{/g) ?? []).length;
      const close = (value.match(/\}/g) ?? []).length;
      expect(open, `${key} 占位符花括号不平衡`).toBe(close);
    }
  });

  it("模板拼接的动态键族全部存在", () => {
    const keys: string[] = [];
    for (const entry of Object.values(MESSAGE_KEYS)) {
      keys.push(entry.title, entry.detail);
    }
    const views: readonly VisualizationViewMode[] = ["composite", "waveform", "spectrogram", "spectrum", "split"];
    keys.push(...views.map((view) => `visual.view.${view}`));
    const severities: readonly DiagnosisSeverity[] = ["info", "warning", "critical"];
    keys.push(...severities.map((severity) => `severity.${severity}`));
    const statuses: readonly MetricStatus[] = ["pass", "warn", "fail"];
    keys.push(...statuses.map((status) => `status.${status}`), ...statuses.map((status) => `verify.overall.${status}`));
    const sources: readonly ParamSource[] = ["default", "derived", "model", "user"];
    keys.push(...sources.map((source) => `source.${source}`));
    keys.push(...PIPELINE_STAGES.map((stage) => `workbench.stage.${stage}`));
    const l2Modules = PARAM_MODULES.filter((module) => module !== "diagnosis" && module !== "global");
    keys.push(...l2Modules.map((module) => `parameter.module.${module}`));
    keys.push(...BUILT_IN_PRESETS.map((preset) => `preset.category.${preset.category}`));
    const metricKeys = ["lufs", "lra", "truePeak", "mud", "harsh", "hfCutoff", "correlation"] as const;
    keys.push(...metricKeys.map((key) => `metric.${key}`));
    const workspaceStatuses = ["processed", "skipped", "failed", "cancelled"] as const;
    keys.push(...workspaceStatuses.map((status) => `workspace.status.${status}`));
    // 小白层：机架 15 个模块的讲解四段、10 条术语、术语名与简单 / 专业模式播报。
    const rackModules = listModuleGroups("product").map((group) => group.module);
    for (const module of rackModules) {
      for (const section of ["what", "when", "how", "tip"] as const) {
        keys.push(`guide.module.${module}.${section}`);
      }
    }
    const glossaryTerms = [
      "lufs",
      "truePeak",
      "sibilance",
      "noiseFloor",
      "reverb",
      "dynamics",
      "eq",
      "clipping",
      "compression",
      "stereoWidth",
    ] as const;
    keys.push(
      ...glossaryTerms.map((term) => `glossary.${term}`),
      ...glossaryTerms.map((term) => `glossary.name.${term}`),
    );
    keys.push("console.mode.announce.simple", "console.mode.announce.pro");
    // 引导 7 步标题与正文。
    for (const step of ["import", "diagnosis", "preset", "l1", "module", "ab", "agent"] as const) {
      keys.push(`guide.tour.${step}.title`, `guide.tour.${step}.body`);
    }
    // Agent 快捷模板 5 条。
    for (const template of ["clear", "harsh", "quiet", "noise", "explain"] as const) {
      keys.push(`agent.template.${template}`);
    }
    expect(keys.filter((key) => !hasMessage(key))).toEqual([]);
  });
});
