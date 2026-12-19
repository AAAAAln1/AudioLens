/**
 * 内置预设应用用例：一键增强、强度切换、指标摘要与撤销。
 *
 * 与 App.vue 解耦，便于单测与复用；所有参数变更都经宿主校验。
 */
import { computed, ref, type ComputedRef, type Ref } from "vue";
import { buildPresetState, getBuiltInPreset, type PresetIntensity } from "../core/params/builtin-presets";
import type { ParamState } from "../core/params/types";
import type { ProcessResult } from "../core/process/types";
import type { VerifyReport } from "../core/verify/types";

/** 内置预设宿主依赖。 */
export interface BuiltInPresetDeps {
  /** 当前参数。 */
  getParams(): ParamState;
  /** 应用参数并处理。 */
  applyParams(params: ParamState): Promise<{ readonly cancelled: boolean; readonly result: ProcessResult | null }>;
  /** 恢复参数。 */
  setParams(params: ParamState): void;
  /** 使处理结果失效。 */
  invalidateResult(reason: string): void;
  /** 当前验证报告。 */
  getVerifyReport(): VerifyReport | null;
  /** 处理中（禁止重复应用）。 */
  isBusy(): boolean;
}

/** useBuiltInPreset 返回值。 */
export interface UseBuiltInPresetReturn {
  /** 当前强度。 */
  readonly intensity: Ref<PresetIntensity>;
  /** 当前生效预设 ID。 */
  readonly activeId: Ref<string | null>;
  /** 最近一次结果说明。 */
  readonly note: Ref<string | null>;
  /** 撤销是否可用。 */
  readonly undoAvailable: ComputedRef<boolean>;
  /** 指标摘要（含 LUFS 与真峰值对比）。 */
  readonly resultSummary: ComputedRef<string | null>;
  /** 应用预设。 */
  apply(id: string, strength?: PresetIntensity): Promise<void>;
  /** 撤销。 */
  undo(): void;
  /** 清空状态（导入新文件/重置会话时调用）。 */
  reset(): void;
}

/**
 * 创建内置预设用例。
 *
 * @param deps 宿主依赖
 * @returns 状态与动作
 */
export function useBuiltInPreset(deps: BuiltInPresetDeps): UseBuiltInPresetReturn {
  const intensity = ref<PresetIntensity>("standard");
  const activeId = ref<string | null>(null);
  const note = ref<string | null>(null);
  const undoParams = ref<ParamState | null>(null);

  const undoAvailable = computed<boolean>(() => undoParams.value !== null);

  const resultSummary = computed<string | null>(() => {
    if (!note.value) {
      return null;
    }
    const report = deps.getVerifyReport();
    if (!report) {
      return note.value;
    }
    const parts = [note.value];
    const lufs = report.metrics.find((metric) => metric.key === "lufs");
    const truePeak = report.metrics.find((metric) => metric.key === "truePeak");
    if (lufs) {
      parts.push(`LUFS ${lufs.before.toFixed(1)} → ${lufs.after.toFixed(1)}（${lufs.status}）`);
    }
    if (truePeak) {
      parts.push(`真峰值 ${truePeak.after.toFixed(2)} dBTP（${truePeak.status}）`);
    }
    return parts.join(" · ");
  });

  /**
   * 强度中文标签。
   *
   * @param value 强度
   * @returns 标签
   */
  function intensityLabel(value: PresetIntensity): string {
    return value === "light" ? "轻" : value === "strong" ? "强" : "标准";
  }

  /**
   * 应用预设。
   *
   * @param id 预设 ID
   * @param strength 确认增强时选择的强度
   * @throws AudioLensError 参数非法或处理失败
   */
  async function apply(id: string, strength: PresetIntensity = "standard"): Promise<void> {
    const definition = getBuiltInPreset(id);
    if (!definition || deps.isBusy()) {
      return;
    }
    const previous = deps.getParams();
    const baked = buildPresetState(definition, strength, previous);
    const prior = { id: activeId.value, intensity: intensity.value, note: note.value, undo: undoParams.value };
    undoParams.value ??= previous;
    intensity.value = strength;
    activeId.value = id;
    note.value = `已应用「${definition.name}」· ${intensityLabel(strength)}档`;
    try {
      const outcome = await deps.applyParams(baked.state);
      if (outcome.cancelled) {
        note.value = `已应用「${definition.name}」，处理已取消；可重新应用。`;
      }
    } catch (error) {
      activeId.value = prior.id;
      intensity.value = prior.intensity;
      note.value = prior.note;
      undoParams.value = prior.undo;
      deps.setParams(previous);
      deps.invalidateResult("预设应用失败：恢复参数");
      throw error;
    }
  }

  /**
   * 撤销预设。
   */
  function undo(): void {
    const previous = undoParams.value;
    if (!previous) {
      return;
    }
    deps.setParams(previous);
    deps.invalidateResult("撤销内置预设：处理结果失效");
    undoParams.value = null;
    activeId.value = null;
    note.value = "已撤销内置预设，参数恢复到应用前。";
  }

  /**
   * 清空状态。
   */
  function reset(): void {
    intensity.value = "standard";
    undoParams.value = null;
    activeId.value = null;
    note.value = null;
  }

  return { intensity, activeId, note, undoAvailable, resultSummary, apply, undo, reset };
}
