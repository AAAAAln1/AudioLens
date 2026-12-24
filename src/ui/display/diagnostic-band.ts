import { computed, provide, type InjectionKey, type Ref } from "vue";
import { SPECTROGRAM_PADDING } from "./padding";
import type { DiagnosisReport } from "../../core/diagnose/types";
import { TONE_RANGES } from "../../core/measure/spectrum";

/** 首要提示按严重度选取。同等级保持原建议顺序，不改变处理链。 */
export function primaryFinding(report: Pick<DiagnosisReport, "findings"> | null) {
  const findings = report?.findings.filter((item) => item.repairability !== "none") ?? [];
  return (
    findings.find((item) => item.severity === "critical") ??
    findings.find((item) => item.severity === "warning") ??
    findings[0]
  );
}

/** 仅为确有测量区间的主诊断标出频段，不为削波等时域问题推测频率。 */
export function diagnosticBand(report: Pick<DiagnosisReport, "findings"> | null) {
  const code = primaryFinding(report)?.code;
  if (code !== "TONE_MUD" && code !== "TONE_HARSH" && code !== "TONE_LOW_NULL") return null;
  const [low, high] = TONE_RANGES[code];
  return { code, low, high, label: `${low}–${high} Hz` };
}

export const diagnosticBandKey: InjectionKey<Ref<ReturnType<typeof diagnosticBand>>> = Symbol("diagnosticBand");

export function provideDiagnosticBand(report: () => DiagnosisReport | null): void {
  provide(
    diagnosticBandKey,
    computed(() => diagnosticBand(report())),
  );
}

/** 频率坐标与热图共用尺度和内边距，所选频段超出奈奎斯特频率时不画标记。 */
export function bandMarker(
  range: NonNullable<ReturnType<typeof diagnosticBand>>,
  height: number,
  sampleRate: number,
  log: boolean,
) {
  const limit = Math.min(20000, sampleRate / 2);
  if (!Number.isFinite(limit) || range.high > limit) return null;
  const { left, right, top, bottom } = SPECTROGRAM_PADDING;
  const span = height - top - bottom;
  const start = freqRatio(range.high, limit, log);
  const size = (start - freqRatio(range.low, limit, log)) * span;
  if (size < 3) return null;
  return {
    ...range,
    style: { top: `${top + (1 - start) * span}px`, height: `${size}px`, left: `${left}px`, right: `${right}px` },
  };
}

export function freqRatio(hz: number, maxHz: number, log: boolean): number {
  const min = log ? 20 : 0;
  if (maxHz <= min) return 0;
  const clamped = Math.max(min, Math.min(maxHz, hz));
  return log ? Math.log(clamped / min) / Math.log(maxHz / min) : clamped / maxHz;
}
