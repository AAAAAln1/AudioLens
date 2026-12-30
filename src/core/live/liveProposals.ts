/**
 * Live 本地提案规则（6.1）：
 * - 明确数值（“人声提高 1 dB”“人声调到 2 dB”）：仅在目标明确、单位与步进合法、设备支持时生成一套精确值。
 * - 模糊审美（“想耐听一点”）：同一基线的两套可比较候选，仅动可编辑节点，第一套不自动抢占。
 * - “再轻一半”：按最近一次保留的原点值减半并量化到步长。
 */
import type { ResolvedPreferences } from "../agent/vnext/preference-resolve";

function cleanPhrase(text: string): string {
  return text
    .normalize("NFKC")
    .trim()
    .replace(/[\s,，。!！?？、;；:：]/g, "")
    .replace(/\.(?!\d)|(?<!\d)\./g, "")
    .replace(/^(请|帮我|麻烦|能不能|可以)+/, "")
    .replace(/[吧好吗呢啊]+$/, "");
}

/** 可编辑控制信息。 */
export interface LiveControlInfo {
  readonly editable: boolean;
  readonly min: number;
  readonly max: number;
  readonly step: number;
  readonly current: number;
  readonly unit: string;
  readonly label: string;
}

/** 数值目标参数。 */
export type LiveNumericParam = "speech" | "bass" | "treble" | "width";

export interface LiveNumericRequest {
  readonly param: LiveNumericParam;
  readonly mode: "relative" | "absolute";
  readonly value: number;
}

const PARAM_LABELS: Record<LiveNumericParam, string> = {
  speech: "人声",
  bass: "低音",
  treble: "高频",
  width: "空间宽度",
};

function paramOf(text: string): LiveNumericParam | null {
  if (/人声|歌声|说话|对白|语音|讲话/.test(text)) return "speech";
  if (/低音|低频/.test(text)) return "bass";
  if (/高音|高频|明亮|亮度/.test(text)) return "treble";
  if (/空间|声场|宽度/.test(text)) return "width";
  return null;
}

function round3(value: number): number {
  return Number(value.toFixed(3));
}

/**
 * 解析明确数值目标；无数字表达返回 null；数值表达非法返回错误说明。
 *
 * @param text 用户输入
 * @returns 数值请求、错误说明或 null
 */
export function parseLiveNumeric(text: string): LiveNumericRequest | { readonly error: string } | null {
  const input = cleanPhrase(text);
  if (!input) return null;
  if (/输入增益|总音量|系统音量|主音量|推子|静音/.test(input)) {
    return { error: "输入增益和音量属于音量控制，助手不会自动修改，请手动调整。" };
  }
  const clause = input.replace(/(?:低音|低频|高音|高频|人声|空间宽度)(?:别动|不变|保持原样|还是原样)/g, "");
  const param = paramOf(clause);
  if (!param) return null;
  const absolute = /(?:调到|调至|设为|设置为|调成|改成|设为|达到|到)\s*(-?\d+(?:\.\d+)?)\s*(db|分贝|%)?/i.exec(input);
  const relative =
    /(提高|增加|升高|提升|调高|拉高|上升|增强|加|降低|减小|减少|压低|调低|减弱|降|减)\s*(\d+(?:\.\d+)?)\s*(db|分贝|%)?/i.exec(
      input,
    );
  if (!absolute && !relative) {
    if (/\d/.test(input)) {
      return { error: `没能理解“${text.trim().slice(0, 24)}”的数值目标；请说“人声提高 1 dB”或“人声调到 2 dB”。` };
    }
    return null;
  }
  const match = absolute ?? relative!;
  if (
    !/^(人声|歌声|说话|对白|语音|讲话|低音|低频|高音|高频|明亮|亮度|空间宽度|空间|声场|宽度)$/.test(
      clause.replace(match[0], "").replace(/^(把|将)/, ""),
    )
  ) {
    return { error: "请一次只描述一个明确的数值目标，并保留单位。" };
  }
  if (absolute) {
    const rawUnit = absolute[2]?.toLowerCase();
    if (param !== "width" && rawUnit !== "db" && rawUnit !== "分贝") {
      return { error: `${PARAM_LABELS[param]}使用 dB 作为单位；空间宽度使用 %。` };
    }
    if (param === "width" && rawUnit !== "%") {
      return { error: "空间宽度使用百分比（%）作为单位。" };
    }
    const value = Number(absolute[1]);
    if (!Number.isFinite(value)) return { error: "数值无效，请给出明确的数字。" };
    return { param, mode: "absolute", value };
  }
  const matched = relative!;
  const rawUnit = matched[3]?.toLowerCase();
  if (param !== "width" && rawUnit !== "db" && rawUnit !== "分贝") {
    return { error: `${PARAM_LABELS[param]}使用 dB 作为单位；请说“${PARAM_LABELS[param]}提高 1 dB”。` };
  }
  if (param === "width" && rawUnit !== "%") {
    return { error: "空间宽度使用百分比（%）作为单位。" };
  }
  const amount = Number(matched[2]);
  if (!Number.isFinite(amount) || amount <= 0) return { error: "数值无效，请给出明确的数字。" };
  const negative = /^(降低|减小|减少|压低|调低|减弱|降|减)/.test(matched[1]!);
  return { param, mode: "relative", value: negative ? -amount : amount };
}

/** 单个候选方案。 */
export interface LiveProposalCandidate {
  readonly id: string;
  readonly label: string;
  readonly patch: Readonly<Record<string, number>>;
}

/** 提案结果。 */
export interface LiveProposal {
  readonly kind: "single" | "two" | "none";
  readonly candidates: readonly LiveProposalCandidate[];
  readonly message: string;
}

const COMFORT_PATTERN = /耐听|听着舒服|想听.*舒服|舒服一点|柔和一点|别太刺耳|不那么刺耳|不刺耳/;

/**
 * 构造本地候选提案（数值精确值 / 耐听两套 / 无）。
 *
 * @param input 原话、基线参数与控制查询
 * @returns 提案
 */
export function buildLiveProposal(input: {
  readonly text: string;
  readonly preferences?: ResolvedPreferences;
  readonly control: (param: LiveNumericParam) => LiveControlInfo | null;
}): LiveProposal {
  const numeric = parseLiveNumeric(input.text);
  if (numeric && "error" in numeric) {
    return { kind: "none", candidates: [], message: numeric.error };
  }
  if (numeric) {
    const info = input.control(numeric.param);
    const label = PARAM_LABELS[numeric.param];
    if (!info || !info.editable) {
      return { kind: "none", candidates: [], message: `当前设备不支持调节${label}，未生成任何方案。` };
    }
    const rawTarget = numeric.mode === "relative" ? info.current + numeric.value : numeric.value;
    const target = round3(rawTarget);
    const step = info.step > 0 ? info.step : numeric.param === "width" ? 1 : 0.1;
    if (!Number.isFinite(target) || target < info.min - 1e-9 || target > info.max + 1e-9) {
      return {
        kind: "none",
        candidates: [],
        message: `${label}目标 ${round3(rawTarget)}${info.unit} 超出可调范围 ${info.min}–${info.max}${info.unit}（当前 ${info.current}${info.unit}，步长 ${step}${info.unit}），未生成方案。`,
      };
    }
    const steps = rawTarget / step;
    if (Math.abs(steps - Math.round(steps)) > 1e-6) {
      return {
        kind: "none",
        candidates: [],
        message: `${label}需要按步长 ${step}${info.unit} 调整（可调范围 ${info.min}–${info.max}${info.unit}，当前 ${info.current}${info.unit}），未偷换默认值。`,
      };
    }
    if (Math.abs(target - info.current) < 1e-9) {
      return { kind: "none", candidates: [], message: `${label}已经是 ${target}${info.unit}，没有变化，未写入设备。` };
    }
    return {
      kind: "single",
      candidates: [{ id: "c1", label: `${label} ${target}${info.unit}`, patch: { [numeric.param]: target } }],
      message: `将${label}从 ${info.current}${info.unit} 调到 ${target}${info.unit}（精确值已锁定）。点击试听后才会生效。`,
    };
  }
  if (COMFORT_PATTERN.test(cleanPhrase(input.text))) {
    if (/(高音|高频)(别动|不变|保持原样|还是原样)/.test(cleanPhrase(input.text))) {
      return { kind: "none", candidates: [], message: "高频已受保护，当前没有符合要求的耐听方案。" };
    }
    const info = input.control("treble");
    if (!info || !info.editable) {
      return { kind: "none", candidates: [], message: "当前设备不支持调节高频，无法给出“耐听一点”的可行方案。" };
    }
    const step = info.step > 0 ? info.step : 0.1;
    const targets: number[] = [];
    const preference = input.preferences?.hints.find((hint) => hint.direction === "treble" && hint.sign === "less");
    // 只偏置尚未调低的起点。已有调低量时不叠加偏好，明确数值走上面的独立分支。
    const bias =
      preference && info.current >= 0 ? { slight: 0.25, moderate: 0.5, clear: 0.75 }[preference.strength] : 0;
    for (const delta of [-1.5 - bias, -3 - bias]) {
      const raw = Math.max(info.min, Math.min(info.max, info.current + delta));
      const quantized = round3(Math.round(raw / step) * step);
      if (quantized === info.current || targets.includes(quantized)) continue;
      targets.push(quantized);
    }
    if (targets.length === 0) {
      return {
        kind: "none",
        candidates: [],
        message: `高频已在可调边界附近（${info.current}${info.unit}），没有更柔和的可行设置。`,
      };
    }
    const candidates = targets.map((target, index) => ({
      id: `c${index + 1}`,
      label: index === 0 ? "轻微收一点高频" : "更柔一点的高频",
      patch: { treble: target },
    }));
    if (candidates.length === 1) {
      return {
        kind: "single",
        candidates,
        message: `当前范围只支持一套可行设置：高频 ${info.current} → ${targets[0]}${info.unit}。点击试听后才会生效。`,
      };
    }
    const display = input.preferences?.interactions;
    const detail = /技术细节|详细参数/.test(input.text);
    const blind = display?.blindLabels === "on" && !detail;
    const brief = blind || (display?.detail === "concise" && !detail);
    const prefix = bias && !blind ? `已参考本机偏好「${preference!.summary}」。` : "";
    const description = brief
      ? "已准备两套可比较的设置。"
      : detail || display?.detail === "technical"
        ? `高频 ${info.current} → ${targets[0]}${info.unit} 或 ${targets[1]}${info.unit}。`
        : "准备了两档高频调整，听听哪档更耐听。";
    return {
      kind: "two",
      candidates: blind ? candidates.map((item) => ({ ...item, label: "盲听" })) : candidates,
      message: `${prefix}${description}点击试听才会临时生效。`,
    };
  }
  return { kind: "none", candidates: [], message: "" };
}

/**
 * “再轻一半”：从最近一次保留的原点值计算减半后的目标（量化到步长）。
 *
 * @param input 当前值、原点值与控制查询
 * @returns 目标补丁与说明
 */
export function deriveHalfTargets(input: {
  readonly current: Readonly<Record<string, number>>;
  readonly origin: Readonly<Record<string, number>>;
  readonly control: (key: string) => LiveControlInfo | null;
  readonly protectedKeys?: readonly string[];
}): { readonly patch: Record<string, number>; readonly skipped: readonly string[] } {
  const patch: Record<string, number> = {};
  const skipped: string[] = [];
  const protectedSet = new Set(input.protectedKeys ?? []);
  for (const [key, currentValue] of Object.entries(input.current)) {
    if (protectedSet.has(key)) continue;
    const originValue = input.origin[key] ?? currentValue;
    if (originValue === currentValue) continue;
    const info = input.control(key);
    if (!info || !info.editable) {
      skipped.push(key);
      continue;
    }
    // 开关型参数不做减半。
    if (info.min === 0 && info.max === 1) continue;
    const raw = currentValue + (currentValue - originValue) * -0.5;
    const step = info.step > 0 ? info.step : 0.1;
    const clamped = Math.max(info.min, Math.min(info.max, raw));
    const target = round3(Math.round(clamped / step) * step);
    if (Math.abs(target - currentValue) < 1e-9) continue;
    patch[key] = target;
  }
  return { patch, skipped };
}
