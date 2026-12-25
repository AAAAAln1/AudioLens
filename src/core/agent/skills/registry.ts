import type { MeasurementResult } from "../../measure/types";
import type { ProcessChain } from "../../process/chain-profile";
import type { ParamState } from "../../params/types";
import { isParamAvailable } from "../../params/consumers";
import { PARAM_SCHEMA_MAP } from "../../params/schema/index";
import { validateState, valuesEqual } from "../../params/validate";
import { liveSpace, edmImpact } from "./music";
import { dialogueRoom, splitSibilance } from "./dialogue";
import { programDelivery, codecHeadroom } from "./delivery";
import { keepLoudness, loudnessRequest, planLoudness } from "../loudness";
import { SKILL_IDS, type AudioSkill, type SkillTurn } from "./types";

const builtins = [liveSpace, edmImpact, dialogueRoom, splitSibilance, programDelivery, codecHeadroom];
const processing = new Set([
  "filter",
  "eq",
  "dynamicEq",
  "denoise",
  "dereverb",
  "deEsser",
  "peak",
  "dynamics",
  "transient",
  "stereo",
  "saturation",
  "loudness",
]);

const productModules = new Map(
  Object.entries(PARAM_SCHEMA_MAP)
    .filter(([key, definition]) => processing.has(definition.module) && isParamAvailable(key, "product"))
    .map(([key, definition]) => [key, definition.module]),
);

/** 只加载随产品编译的定义。隔离坏条目，重复 ID 不允许覆盖先前技能。 */
export function loadSkills(definitions: readonly AudioSkill[] = builtins) {
  const valid = new Map<string, AudioSkill>();
  const errors: string[] = [];
  for (const entry of definitions) {
    if (
      !entry ||
      !SKILL_IDS.includes(entry.id) ||
      valid.has(entry.id) ||
      typeof entry.name !== "string" ||
      !entry.name.trim() ||
      typeof entry.instruction !== "string" ||
      !entry.instruction.trim() ||
      !(entry.match instanceof RegExp) ||
      entry.match.global ||
      entry.match.sticky ||
      entry.match.test("") ||
      !Array.isArray(entry.modules) ||
      !entry.modules.length ||
      !entry.modules.every((key) => processing.has(key)) ||
      typeof entry.decide !== "function"
    ) {
      errors.push(`拒绝无效或重复技能 ${typeof entry?.id === "string" ? entry.id : "未知"}`);
      continue;
    }
    valid.set(entry.id, Object.freeze({ ...entry, modules: Object.freeze([...entry.modules]) }));
  }
  return { skills: Object.freeze([...valid.values()]), errors: Object.freeze(errors) };
}

export const AUDIO_SKILLS = loadSkills();

function validMeasurement(m: MeasurementResult): boolean {
  return (
    [1, 2].includes(m.channels) &&
    m.sampleRate >= 8000 &&
    Number.isSafeInteger(m.samplesPerChannel) &&
    m.samplesPerChannel > 0 &&
    Array.isArray(m.bands) &&
    m.bands.length === 17 &&
    Array.isArray(m.resonances) &&
    m.resonances.every((r) => [r?.frequencyHz, r?.gainDb, r?.q].every(Number.isFinite)) &&
    [
      m.sampleRate,
      m.lufs,
      m.peakDb,
      m.rmsDb,
      m.silenceRatio,
      m.crestDb,
      m.truePeakDbtp,
      m.harshDb,
      m.sideMidDb,
      m.correlation,
      m.stereoBand?.monoLossDb,
      m.stereoBand?.mid?.correlation,
      m.stereoBand?.high?.correlation,
      m.repair?.snrDb,
      m.repair?.noiseFloorDb,
      m.repair?.reverbRatio,
      m.repair?.sibilanceRatio,
      m.clipping?.ratio,
      ...m.bands.map((b) => b?.energyDb),
    ].every(Number.isFinite)
  );
}

const readOnly =
  /解释|建议|如何|为什么|怎么|分析|评估|检查|对比|区别|只读|是否|能否|可以吗|[?？]|讲讲|介绍|原理|什么|方案|会不会|需要吗|吗[。！!\s]*$|只说|只看|只问|先看看/;
const cancelled =
  /暂停|取消|禁止|先别|别动|别去|别改|别调|别给|别加|别做|不(?:要|用|许|必|想|做|需要|准|会|能|得|去|改|调|修改|改变)/;
const operation =
  /应用|处理|调整|调成|调到|调至|做到|设成|增强|优化|修复|还原|改善|加强|放宽|拓宽|扩宽|提升|控制|限制|抑制|降低|压低|压住|减少|减轻|去除|去掉|去齿音|去混响|去回声|降噪|对齐|匹配|设置|预留|做成|请做|执行|增加|强化|更有|更强|更宽|更清楚|更清晰|改成/;
const deniedOperation = new RegExp(`(?:不|别|勿)\\s*(?:再|直接|自动)?(?:${operation.source})`);

/** 只按当前请求分派，不从文件名、历史输出或模型文字触发动作。 */
export function planSkillTurn(
  text: string,
  measurement: MeasurementResult | null,
  params: ParamState,
  chain: ProcessChain,
  skills: readonly AudioSkill[] = AUDIO_SKILLS.skills,
): SkillTurn | null {
  if (/^(?:你好|您好|嗨|hi|hello|帮助|技能列表|你能做什么|有哪些技能)[！!。?？\s]*$/i.test(text)) {
    return {
      message: `你好，我可以处理${skills.map((s) => s.name).join("、")}。可先问“如何保留现场声场”，或载入音频后说“增强电音底鼓”。`,
    };
  }
  let hits = skills.filter((entry) => entry.match.test(text) || text.includes(entry.name));
  if (loudnessRequest(text, measurement?.lufs).preserve && !/响度|音量|交付|标准|归一/.test(text)) {
    hits = hits.filter((entry) => entry.id !== "program-delivery");
  }
  if (!hits.length) return null;
  if (/导出|写入|删除|覆盖文件|封装|撤销|回滚/.test(text)) {
    return { message: "请将音频调整与导出、文件操作或撤销分开提交。本轮未修改参数或文件。" };
  }
  if (
    hits.length === 2 &&
    hits.some((s) => s.id === "program-delivery") &&
    hits.some((s) => s.id === "codec-headroom")
  ) {
    hits = hits.filter((s) => s.id === "codec-headroom");
  }
  if (hits.length > 1) {
    return {
      message: `检测到多个目标（${hits.map((s) => s.name).join("、")}）。请分轮处理，以便分别复测与撤销。本轮未修改参数。`,
    };
  }
  const skill = hits[0]!;
  const help = `「${skill.name}」${skill.instruction}`;
  if (!measurement) return { message: `${help} 请先载入音频并完成诊断。` };
  if (chain !== "product" || !validMeasurement(measurement) || measurement.peakDb <= -120 || measurement.lufs <= -120) {
    return { message: `「${skill.name}」当前处理链、静音或无效测量无法支持可靠判断，未修改参数。` };
  }
  if (
    measurement.samplesPerChannel < measurement.sampleRate * 0.4 ||
    (skill.id === "split-sibilance" && measurement.sampleRate <= 18000)
  ) {
    return { message: `「${skill.name}」片段不足 400 ms 或采样率不足以覆盖分析频带，未修改参数。` };
  }
  if (
    /选区|局部|(?:仅|只).{0,6}(?:drop|副歌|前奏|段落|某段|这段)|第\s*\d+\s*秒|\d+\s*(?:秒|s)\s*[-至到]|\d+:\d{2}/i.test(
      text,
    )
  ) {
    return { message: `「${skill.name}」只支持全曲分析与调整，未对局部请求执行整曲处理。` };
  }
  try {
    const intensity = /轻档|轻微|轻度|轻一点/.test(text)
      ? "light"
      : /强档|强度高|强力/.test(text)
        ? "strong"
        : "standard";
    const decision = skill.decide({ text, measurement, params, intensity });
    const patch = { ...decision.patch };
    const goal = planLoudness(
      {
        skillId: skill.id,
        type: "custom",
        userText: text,
        target: decision.target,
        tolerance: decision.tolerance ?? {},
        priority: "primary",
        constraints: ["no_nan", "no_clipping", "no_output_over_1", "param_range"],
        measurable: true,
      },
      patch,
      measurement.lufs,
    );
    const keys = Object.keys(decision.patch).length ? Object.keys(patch) : [];
    // 规划阶段只读未修改的条目，完整校验合并结果。执行阶段仍由宿主深拷贝事务快照。
    const state: ParamState = Object.create(null);
    for (const key of Object.keys(params)) state[key] = params[key]!;
    let changed = false;
    const allowed = keys.every((key) => {
      const module = productModules.get(key);
      if (!module || !skill.modules.includes(module)) return false;
      const value = patch[key];
      if (!valuesEqual(params[key]?.value, value)) changed = true;
      state[key] = { value, source: "model", reason: null };
      return true;
    });
    if (
      !allowed ||
      !validateState(state).ok ||
      !Object.keys(decision.target).length ||
      !Object.values(decision.target).every(Number.isFinite) ||
      !Object.values(decision.tolerance ?? {}).every((value) => Number.isFinite(value) && value >= 0)
    ) {
      return { message: `「${skill.name}」参数越界或不兼容，已拒绝整组调整。请检查目标值及步长。` };
    }
    const message = `「${skill.name}」${decision.evidence}`;
    const operationText = text.replace(keepLoudness, "");
    const intent =
      skill.id === "edm-impact"
        ? operationText.replace(/不要(?:削弱|削减|削|切掉|切|砍掉|砍)低频/g, "")
        : operationText;
    const labelOnly = text.trim() === skill.name || /^现场还原[。！!\s]*$/.test(text);
    if (
      labelOnly ||
      readOnly.test(intent) ||
      cancelled.test(intent) ||
      deniedOperation.test(intent) ||
      !operation.test(intent)
    ) {
      return { skill, message: `${message}${skill.instruction} 本轮仅分析，未修改参数。` };
    }
    if (!keys.length) return { message: `${message}当前条件不足以建议调整，未修改参数。` };
    if (!changed) return { message: `${message}参数已匹配，无需重复处理。` };
    return {
      skill,
      message,
      action: {
        confirm: /确认|先问我|审批/.test(text),
        patch,
        goal,
      },
    };
  } catch {
    return { message: `「${skill.name}」无法生成有效提案，本轮未修改参数。` };
  }
}
