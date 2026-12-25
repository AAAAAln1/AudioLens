import { highPass, highShelf, lowPass, lowShelf, peaking, type BiquadCoefficients } from "../dsp/biquad";

export type Patch = Record<string, number>;
export type Layout = 10 | 31;
export const centers = {
  10: [31.5, 63, 125, 250, 500, 1000, 2000, 4000, 8000, 16000],
  31: [
    20, 25, 31.5, 40, 50, 63, 80, 100, 125, 160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
    4000, 5000, 6300, 8000, 10000, 12500, 16000, 20000,
  ],
};
export const maxHz = (rate: number) => Math.min(20000, rate * 0.45);
function param(
  id: string,
  name: string,
  unit: string,
  min: number,
  max: number,
  value: number,
  step = 0.1,
  smoothing = 10,
) {
  return {
    id,
    name,
    unit,
    min,
    max,
    step,
    default: value,
    smoothing,
    latencyFrames: 0,
    source: "default",
    schemaVersion: 1,
  };
}
const toggle = (id: string, name: string) => param(id, name, "", 0, 1, 0, 1, 20);
export const controls = [
  param("input.gainDb", "输入增益", "dB", -24, 24, 0),
  param("level", "推子", "dB", -96, 12, 0),
  param("pan", "声像", "", -1, 1, 0, 0.01),
  toggle("mute", "静音"),
  toggle("bypass", "旁路增强"),
  param("speech", "人声更清楚", "dB", -12, 12, 0),
  param("bass", "低音更足", "dB", -12, 12, 0),
  param("treble", "高频明亮度", "dB", -12, 12, 0),
  param("width", "空间更宽", "%", 0, 200, 100, 1),
  toggle("hpfOn", "高通"),
  param("hpf", "截止频率", "Hz", 20, 300, 80, 1),
  toggle("gateOn", "噪声门"),
  param("gate", "门限", "dBFS", -80, -10, -50),
  param("noise", "连续降噪", "dB", 0, 18, 0),
  toggle("essOn", "齿音抑制"),
  param("ess", "齿音起点", "Hz", 4000, 10000, 6000, 100),
  toggle("compOn", "动态压缩"),
  param("threshold", "压缩阈值", "dBFS", -60, 0, -24),
  param("ratio", "压缩比", ":1", 1, 20, 3),
  param("attack", "启动", "ms", 1, 200, 10, 1),
  param("release", "释放", "ms", 20, 2000, 120, 1),
  param("makeup", "补偿增益", "dB", -12, 12, 0),
  toggle("graphic31", "31 段均衡器"),
  toggle("eqOff", "旁路图示均衡器"),
  toggle("peOff", "旁路参数均衡器"),
  toggle("apo.eqOn", "APO 全局峰值均衡"),
  param("apo.eqGainDb", "APO 1 kHz 增益", "dB", -12, 12, 0),
  toggle("auto", "音量更稳"),
  param("target", "均衡目标", "LUFS", -24, -14, -18),
  toggle("solo", "监听独听"),
  toggle("pre", "推子前发送"),
  toggle("side", "触发闪避"),
  toggle("duck", "背景自动闪避"),
  param("duckThreshold", "闪避门限", "dBFS", -80, -10, -36),
  param("duckDepth", "衰减量", "dB", 0, 24, 12),
  param("duckAttack", "闪避启动", "ms", 1, 200, 30, 1),
  param("hold", "保持", "ms", 0, 2000, 200, 1),
  param("duckRelease", "恢复", "ms", 20, 2000, 450, 1),
  ...["节目", "耳机", "录制"].map((name, i) => param(`send${i}`, `${name}发送`, "%", 0, 100, 100, 1)),
  ...([10, 31] as const).flatMap((n) => centers[n].map((f, i) => param(`g${n}.${i}`, `${f} Hz`, "dB", -12, 12, 0))),
  ...[60, 120, 240, 500, 1000, 2500, 5000, 10000].flatMap((f, i) => [
    toggle(`p${i}.on`, `参数均衡 ${i + 1}`),
    param(`p${i}.type`, "滤波类型", "", 0, 4, 0, 1),
    param(`p${i}.hz`, "频率", "Hz", 20, 20000, f, 1),
    param(`p${i}.q`, "品质因数", "Q", 0.2, 12, 1, 0.1),
    param(`p${i}.db`, "增益", "dB", -12, 12, 0),
  ]),
];
export type Parameter = (typeof controls)[number];
export const dictionary = new Map(controls.map((c) => [c.id, c]));
export const defaults = (): Patch => Object.fromEntries(controls.map((c) => [c.id, c.default]));
export function checked(patch: Patch, rate: number) {
  if (!patch || typeof patch !== "object" || !Object.keys(patch).length || !Number.isFinite(rate) || rate < 8000)
    throw Error("INVALID_PARAM");
  for (const [id, v] of Object.entries(patch)) {
    const c = dictionary.get(id);
    if (
      !c ||
      !Number.isFinite(v) ||
      v < c.min ||
      v > c.max ||
      Math.abs(Math.round(v / c.step) * c.step - v) > 1e-6 ||
      (id.endsWith(".hz") && v > maxHz(rate))
    )
      throw Error("INVALID_PARAM");
  }
  return { ...patch };
}
export const layoutOf = (p: Patch): Layout => (p.graphic31 ? 31 : 10);
export function graphic(p: Patch, rate: number, n = layoutOf(p)) {
  const sections: BiquadCoefficients[] = [];
  centers[n].forEach((f, i) => {
    const db = p[`g${n}.${i}`];
    if (db && f <= maxHz(rate)) sections.push(peaking(rate, f, n === 31 ? 4.32 : 1.414, db));
  });
  return sections;
}
export function filters(p: Patch, rate: number) {
  const list: BiquadCoefficients[] = [];
  if (p.hpfOn) list.push(highPass(rate, p.hpf!, Math.SQRT1_2));
  if (p.bass) list.push(lowShelf(rate, 160, Math.SQRT1_2, p.bass));
  if (p.speech) list.push(peaking(rate, 2500, 0.8, p.speech));
  if (p.treble) list.push(highShelf(rate, 5500, Math.SQRT1_2, p.treble));
  if (!p.eqOff) list.push(...graphic(p, rate));
  if (!p.peOff)
    for (let i = 0; i < 8; i++)
      if (p[`p${i}.on`]) {
        const fn = [peaking, lowShelf, highShelf, highPass, lowPass][p[`p${i}.type`]!]!;
        list.push(fn(rate, p[`p${i}.hz`]!, p[`p${i}.q`]!, p[`p${i}.db`]!));
      }
  return list;
}
export function response(list: BiquadCoefficients[], hz: number, rate: number) {
  const w = (2 * Math.PI * hz) / rate,
    c = Math.cos(w),
    s = Math.sin(w),
    cc = Math.cos(2 * w),
    ss = Math.sin(2 * w);
  const energy = (a: number, b: number, d: number) => (a + b * c + d * cc) ** 2 + (b * s + d * ss) ** 2;
  return list.reduce((sum, k) => sum + 10 * Math.log10(energy(k.b0, k.b1, k.b2) / energy(1, k.a1, k.a2)), 0);
}
export function frequencies(rate: number) {
  const limit = maxHz(rate),
    points = new Set([...centers[10], ...centers[31], limit]);
  for (let i = 0; 20 * 2 ** (i / 24) < limit; i++) points.add(20 * 2 ** (i / 24));
  return [...points].filter((f) => f <= limit).sort((a, b) => a - b);
}
/** 对源曲线的复频响做有界坐标下降。预览阶段不修改任何布局或版本。 */
export function convert(p: Patch, rate: number) {
  const n = layoutOf(p) === 10 ? 31 : 10;
  const source = graphic(p, rate),
    freq = frequencies(rate),
    target = freq.map((f) => response(source, f, rate));
  const preview: Patch = { graphic31: Number(n === 31) };
  const sum = freq.map(() => 0);
  const curves = centers[n].map(() => freq.map(() => 0));
  centers[n].forEach((_, i) => {
    preview[`g${n}.${i}`] = 0;
  });
  if (source.length)
    for (const step of [4, 2, 1, 0.5, 0.2, 0.1])
      for (let pass = 0; pass < 2; pass++)
        centers[n].forEach((hz, i) => {
          if (hz > maxHz(rate)) return;
          const id = `g${n}.${i}`,
            old = preview[id]!,
            last = curves[i]!;
          let best = Infinity;
          for (const offset of [0, 1, -1, 2, -2, 3, -3]) {
            const v = Math.round((old + step * offset) * 10) / 10;
            if (Math.abs(v) > 12) continue;
            const section = [peaking(rate, hz, n === 31 ? 4.32 : 1.414, v)];
            const values = freq.map((f) => response(section, f, rate));
            const err = values.reduce((acc, v, j) => acc + (sum[j]! - last[j]! + v - target[j]!) ** 2, 0);
            if (err < best) {
              best = err;
              curves[i] = values;
              preview[id] = v;
            }
          }
          for (let j = 0; j < sum.length; j++) sum[j] = sum[j]! - last[j]! + curves[i]![j]!;
        });
  const diff = sum.map((v, i) => Math.abs(v - target[i]!)),
    max = Math.max(...diff);
  return {
    preview,
    max,
    at: freq[diff.indexOf(max)]!,
    rms: Math.sqrt(diff.reduce((a, b) => a + b * b, 0) / diff.length),
  };
}
// 不用 EQ 单点峰值衰减整个输入。普通预设从用户输入电平起调，峰值保护仍由输出限幅器负责。
export const listening: Record<string, Patch> = {
  flat: {},
  pop: {
    speech: 1.2, bass: 0.8,
    "g10.1": 0.9, "g10.2": 0.4, "g10.3": -0.6, "g10.4": -0.4, "g10.6": 0.7, "g10.7": 0.8, "g10.8": 0.4,
  },
  electronic: {
    bass: 2.2, treble: 0.4,
    "g10.0": 1.1, "g10.1": 1.5, "g10.2": 0.8, "g10.3": -0.6, "g10.4": -0.4,
    "g10.6": 0.4, "g10.7": 0.6, "g10.8": 0.8, "g10.9": 0.5,
  },
  concert: {
    width: 125, bass: 0.7, speech: 0.5,
    "g10.1": 0.8, "g10.2": 0.4, "g10.5": 0.3, "g10.6": 0.4, "g10.7": 0.6, "g10.8": 0.5, "g10.9": 0.3,
  },
  vocal: {
    speech: 1,
    "g10.1": 0.5, "g10.2": -1, "g10.3": -0.6, "g10.4": 0.4,
    "g10.5": 0.9, "g10.6": 0.9, "g10.7": 0.6, "g10.8": 0.3,
  },
  film: {
    speech: 2.1, compOn: 1, threshold: -14, ratio: 1.2, makeup: 0.1,
    "g10.1": 0.3, "g10.3": -0.4, "g10.4": 0.5, "g10.5": 0.9, "g10.6": 1.1, "g10.7": 0.8, "g10.8": 0.3,
  },
  night: { compOn: 1, threshold: -44, ratio: 1.2, makeup: 5.6, attack: 2, release: 50 },
  lesson: {
    speech: 1.8,
    "g10.1": 1, "g10.2": -1, "g10.3": -1, "g10.4": 0.2,
    "g10.5": 0.6, "g10.6": 0.7, "g10.7": 0.6, "g10.8": 0.2,
  },
  game: {
    speech: 1.1, width: 108,
    "g10.2": -0.2, "g10.4": 0.3, "g10.5": 0.6,
    "g10.6": 0.9, "g10.7": 1.1, "g10.8": 0.7, "g10.9": 0.4,
  },
  rest: {
    treble: -2.5, bass: 0.8,
    "g10.1": 0.6, "g10.2": 0.4, "g10.3": 0.2, "g10.4": 0.2, "g10.6": -0.3, "g10.7": -0.8, "g10.8": -1.2, "g10.9": -1.5,
    "input.gainDb": -1.2,
  },
};
/** 只在手动输入基准上叠加一次长听衰减，切换预设时不累积。 */
export function presetForInput(values: Patch, inputGain = 0): Patch {
  const gain = Math.max(-24, Math.round((inputGain + (values["input.gainDb"] ?? 0)) * 10) / 10);
  return { ...values, "input.gainDb": gain };
}
export function preset(id: string, intensity: number): Patch {
  if (!Object.hasOwn(listening, id) || ![0.5, 1, 1.5].includes(intensity)) throw Error("INVALID_PARAM");
  const p = defaults();
  // 网课轻档仍要突出语音。深夜三档保持轻压缩比，阈值和补偿成对调整，避免重压大声段。
  const factor = id === "lesson" ? 0.5 + intensity * 0.5 : id === "night" ? 1 : intensity;
  for (const [key, value] of Object.entries(listening[id]!)) {
    const base = key === "width" ? 100 : key === "ratio" ? 1 : 0;
    const scale = 1 / dictionary.get(key)!.step;
    p[key] =
      key.endsWith("On") || key === "threshold"
        ? value
        : Math.round((base + (value - base) * factor) * scale) / scale;
  }
  if (id === "night") {
    p.threshold = listening.night!.threshold! - (intensity - 1) * 4;
    p.makeup = Math.round((listening.night!.makeup! + (intensity - 1) * 0.8) * 10) / 10;
  }
  for (const key of [
    "mute",
    "level",
    "pan",
    "pre",
    "solo",
    "side",
    "duck",
    "duckThreshold",
    "duckDepth",
    "duckAttack",
    "hold",
    "duckRelease",
    "send0",
    "send1",
    "send2",
    // 全局 APO 参数不属于通道调音图预设，避免预设/助手路径改写或解除全局状态。
    "apo.eqOn",
    "apo.eqGainDb",
  ])
    delete p[key];
  return p;
}
