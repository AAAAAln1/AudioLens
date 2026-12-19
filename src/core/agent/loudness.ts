import type { AgentGoalSpec, AgentMetricDelta } from "./types";

export const programRequest = /播客|广播|电台|播出|r\s*128|流媒体|spotify|音乐母带|节目响度|响度交付/i;
const lowering =
  /(?:降低|调低|减小|调小|压低|下调|减低)(?:整体|输出|全曲|的|一下|\s)*(?:音量|响度|声音)|(?:音量|响度|声音|整体)(?:再|稍微|\s)*(?:降低|调低|调小|减小|下调|小一?点|低一?点|轻一?点|降\s*\d)|小声一?点|安静一?点/;
export const keepLoudness =
  /(?:不(?:要|用|许|能)?|别|勿)\s*(?:再|自动)?(?:降低|降|调低|减小|调小|压低|下调|改变|调整|改动|动)(?:综合|整体|输出|全曲|的|\s)*(?:音量|响度|声音)|(?:保持|保留)(?:原始|输入|原有|原声|综合)?(?:音量|响度)|(?:音量|响度)不变/;

/** 只有当前用户指定的响度目标能解除保护，dBTP 和普通增益值不算 LUFS。 */
export function loudnessRequest(text: string, input?: number, proposed?: unknown) {
  const value = text.replaceAll("−", "-");
  const targets = value.replace(
    /(?:原声|输入|原始|当前|现在|从|原来|已有|已经)(?:综合)?(?:响度)?\s*(?:是|为|[:：])?\s*-?\d+(?:\.\d+)?\s*(?:lufs|lkfs)/gi,
    "",
  );
  const exact =
    targets.match(/([+-]?\d+(?:\.\d+)?)\s*(?:lufs|lkfs)/i) ??
    targets.match(
      /(?:响度|LUFS|LKFS)\s*(?:目标|调到|降到|降至|提到|设为|到|为|至|[:：])?\s*(-\d+(?:\.\d+)?)(?![\d.]|\s*dBTP)/i,
    );
  if (
    keepLoudness.test(value) ||
    /(?:不要|别|勿).{0,5}(?:降到|调到|设为)\s*-\d|(?:不要|别|勿)让?(?:音量|响度|声音)(?:降低|变小|调低)/.test(value)
  )
    return { preserve: true };
  if (exact) return { preserve: false, lufs: Number(exact[1]) };
  if (/(?:仅|只)(?:需|要)?(?:调整|控制|限制|设置|降低|处理|预留)?(?:真峰值|峰值|编码余量)/.test(value))
    return { preserve: true };
  if (lowering.test(value)) {
    const amount = value.match(/(\d+(?:\.\d+)?)\s*(?:dB(?!TP)|LU\b)/i)?.[1];
    if (input === undefined || !Number.isFinite(input) || input <= -120) return { preserve: false };
    const lufs =
      !amount && typeof proposed === "number" && proposed < input
        ? proposed
        : Math.round((input - Number(amount ?? 2)) * 2) / 2;
    return { preserve: false, lufs };
  }
  if (
    programRequest.test(value) &&
    /响度交付|响度标准|归一|响度规范|R\s*128|(?:播客|广播|电台|播出|流媒体|spotify)(?:响度|标准|规范|交付)|(?:对齐|匹配).{0,8}响度/i.test(
      value,
    )
  ) {
    const lufs = /广播|电台|播出|r\s*128/i.test(value) ? -23 : /流媒体|spotify|音乐母带/i.test(value) ? -14 : -16;
    return { preserve: false, lufs };
  }
  return { preserve: true };
}

/** 同步执行与评估目标，避免模型通过后续迭代重新引入较低的响度。 */
export function planLoudness(
  goal: AgentGoalSpec,
  patch: Record<string, unknown>,
  input?: number,
  modelTarget?: unknown,
): AgentGoalSpec {
  const request = loudnessRequest(goal.userText, input, modelTarget);
  const target = { ...goal.target };
  const tolerance = { ...goal.tolerance };
  delete target.lufsMin;
  delete tolerance.lufsMin;
  delete patch["loudness.preserveInput"];
  if (!request.preserve) {
    const lufs = request.lufs ?? patch["loudness.targetLufs"] ?? target.lufs;
    if (typeof lufs === "number") {
      patch["loudness.enabled"] = true;
      patch["loudness.normalize"] = true;
      patch["loudness.targetLufs"] = lufs;
      target.lufs = lufs;
      tolerance.lufs ??= 0.3;
    }
  } else {
    const measured = input !== undefined && Number.isFinite(input) && input > -120;
    const proposed = patch["loudness.targetLufs"];
    const louder = /更响|响一点|大声|(?:调整|提高|提升|增大|调高)(?:整体)?(?:响度|音量)/.test(goal.userText);
    if (!louder || !measured || typeof proposed !== "number" || proposed < input) delete patch["loudness.targetLufs"];
    if (patch["loudness.enabled"] === false) delete patch["loudness.enabled"];
    if (patch["loudness.normalize"] === false) delete patch["loudness.normalize"];
    delete target.lufs;
    delete tolerance.lufs;
    tolerance.lufsMin = 0.3;
    if (measured) target.lufsMin = input;
  }
  // 若模型只提出了未获授权的响度调整，不单独切换开关或创建事务。
  if (Object.keys(patch).length) {
    patch["loudness.preserveInput"] = request.preserve;
  }
  return { ...goal, target, tolerance };
}

/** 规划阶段缺少测量时，按本轮实际输入补齐下限。编码复测沿用同一容差。 */
export function loudnessMetric(goal: AgentGoalSpec, before: number, after: number): AgentMetricDelta | null {
  const minimum = goal.target.lufsMin ?? (goal.tolerance.lufsMin !== undefined ? before : undefined);
  const fallback = goal.type === "loudness" || goal.type === "broadcast" ? -16 : undefined;
  const target = minimum ?? goal.target.lufs ?? fallback;
  if (target === undefined) return null;
  const tolerance = (minimum === undefined ? goal.tolerance.lufs : goal.tolerance.lufsMin) ?? 0.3;
  const error = minimum === undefined ? Math.abs(after - target) : target - after;
  const passed = Number.isFinite(error) && error <= tolerance + 1e-9;
  return { metric: "lufs", before, after, delta: after - before, target, tolerance, passed };
}
