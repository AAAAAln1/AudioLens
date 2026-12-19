/**
 * 合成测试夹具信号（仅测试与评估素材，不属于产品样片）。
 *
 * 三个信号分别对应中低频堆积、高频刺耳+削波、低电平+DC 偏移；
 * 生成逻辑与 `npm run samples` 写出的 WAV 一致，供评估脚本直接使用未量化的 Float32 信号。
 */

/** 夹具名称。 */
export type FixtureName = "classroom" | "interview" | "voice";

/** 每个夹具的每声道采样点数。 */
const LENGTH = 48000;

/** 夹具采样率。 */
export const FIXTURE_SAMPLE_RATE = 48000;

/** 固定随机种子。 */
const SEED = 0x5eed;

/**
 * mulberry32 伪随机数生成器。
 *
 * @param seed 种子
 * @returns 输出 [0,1) 的随机数函数
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 课堂录音：双声道、低中频堆积与背景噪声。
 *
 * @param rand 随机数函数
 * @returns 两个声道
 */
function classroomSample(rand: () => number): Float32Array[] {
  const left = new Float32Array(LENGTH);
  const right = new Float32Array(LENGTH);
  for (let i = 0; i < LENGTH; i += 1) {
    const t = i / FIXTURE_SAMPLE_RATE;
    const noise = 0.02 * (2 * rand() - 1);
    const value =
      0.15 * Math.sin(2 * Math.PI * 180 * t) +
      0.1 * Math.sin(2 * Math.PI * 250 * t) +
      0.04 * Math.sin(2 * Math.PI * 1000 * t) +
      noise;
    left[i] = value;
    right[i] = value;
  }
  return [left, right];
}

/**
 * 社团采访：双声道、高频刺耳与轻度削波。
 *
 * @returns 两个声道
 */
function interviewSample(): Float32Array[] {
  const left = new Float32Array(LENGTH);
  const right = new Float32Array(LENGTH);
  for (let i = 0; i < LENGTH; i += 1) {
    const t = i / FIXTURE_SAMPLE_RATE;
    const value =
      0.12 * Math.sin(2 * Math.PI * 3500 * t) +
      0.08 * Math.sin(2 * Math.PI * 2800 * t) +
      0.05 * Math.sin(2 * Math.PI * 500 * t);
    left[i] = value;
    right[i] = value;
  }
  for (let i = 24000; i < 24064; i += 1) {
    const sign = i % 2 === 0 ? 1 : -1;
    left[i] = 1.2 * sign;
    right[i] = -1.2 * sign;
  }
  return [left, right];
}

/**
 * 手机口播：单声道、低电平与 DC 偏移。
 *
 * @returns 一个声道
 */
function voiceSample(): Float32Array[] {
  const mono = new Float32Array(LENGTH);
  for (let i = 0; i < LENGTH; i += 1) {
    const t = i / FIXTURE_SAMPLE_RATE;
    mono[i] = 0.02 * Math.sin(2 * Math.PI * 300 * t) + 0.01;
  }
  return [mono];
}

/**
 * 生成指定夹具的声道。
 *
 * @param name 夹具名
 * @returns 每声道采样
 */
export function syntheticFixture(name: FixtureName): Float32Array[] {
  if (name === "classroom") {
    return classroomSample(mulberry32(SEED));
  }
  if (name === "interview") {
    return interviewSample();
  }
  return voiceSample();
}
