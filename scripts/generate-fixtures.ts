/**
 * 生成分析夹具与 ffmpeg ebur128 参考值。
 *
 * 用法：npm run fixtures
 * 输出：
 * - tests/fixtures/input/*.wav（10 个分析夹具，16-bit PCM、48000 Hz）
 * - tests/fixtures/reference/ebur128.json（ffmpeg 参考响度）
 */
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const SAMPLE_RATE = 48000;
const DURATION_SECONDS = 10;
const SAMPLE_COUNT = SAMPLE_RATE * DURATION_SECONDS;
const INPUT_DIR = path.resolve("tests/fixtures/input");
const REFERENCE_DIR = path.resolve("tests/fixtures/reference");

/**
 * mulberry32 确定性伪随机数生成器。
 *
 * @param seed 32 位种子
 * @returns [0,1) 生成函数
 */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * 写入 16-bit PCM WAV。
 *
 * @param fileName 文件名
 * @param channels 每声道采样
 */
function writeWav(fileName: string, channels: Float32Array[]): void {
  const channelCount = channels.length;
  const bytesPerSample = 2;
  const dataLength = SAMPLE_COUNT * channelCount * bytesPerSample;
  const buffer = Buffer.alloc(44 + dataLength);
  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataLength, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(channelCount, 22);
  buffer.writeUInt32LE(SAMPLE_RATE, 24);
  buffer.writeUInt32LE(SAMPLE_RATE * channelCount * bytesPerSample, 28);
  buffer.writeUInt16LE(channelCount * bytesPerSample, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataLength, 40);
  let offset = 44;
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    for (let c = 0; c < channelCount; c += 1) {
      const channel = channels[c];
      if (!channel) {
        throw new Error("声道数据缺失");
      }
      const sample = Math.max(-1, Math.min(1, channel[i] ?? 0));
      buffer.writeInt16LE(Math.round(sample * 32767), offset);
      offset += 2;
    }
  }
  fs.writeFileSync(path.join(INPUT_DIR, fileName), buffer);
}

/** 生成单声道正弦。 */
function makeSine(frequency: number, amplitude: number): Float32Array {
  const channel = new Float32Array(SAMPLE_COUNT);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    channel[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
  }
  return channel;
}

/** 生成 10 个分析夹具。 */
function generateFixtures(): void {
  fs.mkdirSync(INPUT_DIR, { recursive: true });

  writeWav("sine-1k.wav", [makeSine(1000, 0.1414213562373095)]);
  writeWav("hot-sine.wav", [makeSine(1000, 0.9)]);
  writeWav("silence.wav", [new Float32Array(SAMPLE_COUNT)]);

  const dc = new Float32Array(SAMPLE_COUNT);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    dc[i] = 0.02 + 0.01 * Math.sin((2 * Math.PI * 300 * i) / SAMPLE_RATE);
  }
  writeWav("dc-offset.wav", [dc]);

  const clipped = new Float32Array(SAMPLE_COUNT);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    clipped[i] = Math.max(-1, Math.min(1, 1.2 * Math.sin((2 * Math.PI * 1000 * i) / SAMPLE_RATE)));
  }
  writeWav("clipped.wav", [clipped, clipped]);

  const hfCut = new Float32Array(SAMPLE_COUNT);
  const hfPartials = [351.5625, 703.125, 1054.6875, 3046.875, 6000, 9000, 10968.75];
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    let value = 0;
    for (const frequency of hfPartials) {
      value += 0.08 * Math.sin((2 * Math.PI * frequency * i) / SAMPLE_RATE);
    }
    hfCut[i] = value;
  }
  writeWav("hf-cut.wav", [hfCut, hfCut]);

  const mud = new Float32Array(SAMPLE_COUNT);
  const mudRand = mulberry32(0x51ee);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const t = i / SAMPLE_RATE;
    const noise = (mudRand() * 2 - 1) * 0.0003;
    mud[i] =
      0.35 * Math.sin(2 * Math.PI * 175.78125 * t) +
      0.25 * Math.sin(2 * Math.PI * 246.09375 * t) +
      0.02 * Math.sin(2 * Math.PI * 996.09375 * t) +
      0.01 * Math.sin(2 * Math.PI * 2988.28125 * t) +
      noise;
  }
  writeWav("mud-bump.wav", [mud, mud]);

  const harsh = new Float32Array(SAMPLE_COUNT);
  const harshRand = mulberry32(0x0a55);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    const t = i / SAMPLE_RATE;
    const noise = (harshRand() * 2 - 1) * 0.0005;
    harsh[i] =
      0.15 * Math.sin(2 * Math.PI * 2800.78125 * t) +
      0.3 * Math.sin(2 * Math.PI * 3503.90625 * t) +
      0.03 * Math.sin(2 * Math.PI * 503.90625 * t) +
      0.02 * Math.sin(2 * Math.PI * 105.46875 * t) +
      noise;
  }
  writeWav("harsh-bump.wav", [harsh, harsh]);

  const regular = new Float32Array(SAMPLE_COUNT);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    regular[i] = 0.05 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  for (let click = 0; click < SAMPLE_COUNT; click += 6144) {
    regular[click] = (regular[click] ?? 0) + 0.6;
  }
  writeWav("clicks-regular.wav", [regular, regular]);

  const varied = new Float32Array(SAMPLE_COUNT);
  for (let i = 0; i < SAMPLE_COUNT; i += 1) {
    varied[i] = 0.05 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  const variedRand = mulberry32(0x7a11);
  let position = 0;
  while (position < SAMPLE_COUNT) {
    varied[position] = (varied[position] ?? 0) + 0.45 + variedRand() * 0.2;
    position += 2000 + Math.floor(variedRand() * 7000);
  }
  writeWav("clicks-varied.wav", [varied, varied]);
}

/** 调用 ffmpeg ebur128 生成参考响度。 */
function generateEbur128Reference(): void {
  fs.mkdirSync(REFERENCE_DIR, { recursive: true });
  const files = fs
    .readdirSync(INPUT_DIR)
    .filter((name) => name.endsWith(".wav"))
    .sort();
  const reference: Record<string, { integratedLufs: number | null; lra: number | null; truePeakDbtp: number | null }> =
    {};

  for (const name of files) {
    const fullPath = path.join(INPUT_DIR, name);
    const result = spawnSync(
      "ffmpeg",
      ["-hide_banner", "-nostats", "-i", fullPath, "-filter_complex", "ebur128=peak=true", "-f", "null", "-"],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`ffmpeg ebur128 失败：${name}\n${result.stderr ?? ""}`);
    }
    const output = result.stderr ?? "";
    const summaryIndex = output.lastIndexOf("Summary:");
    const summary = summaryIndex >= 0 ? output.slice(summaryIndex) : output;
    const integrated = /I:\s+(-?[\d.]+|-inf)\s+LUFS/.exec(summary);
    const lra = /LRA:\s+(-?[\d.]+|-inf)\s+LU/.exec(summary);
    const peak = /Peak:\s+(-?[\d.]+|-inf)\s+dBFS/.exec(summary);
    if (!integrated || !lra || !peak) {
      throw new Error(`ffmpeg 输出解析失败：${name}`);
    }
    const toNumber = (value: string | undefined): number | null => {
      if (value === undefined || value === "-inf") {
        return null;
      }
      return Number(value);
    };
    reference[name] = {
      integratedLufs: toNumber(integrated[1]),
      lra: toNumber(lra[1]),
      truePeakDbtp: toNumber(peak[1]),
    };
  }

  fs.writeFileSync(path.join(REFERENCE_DIR, "ebur128.json"), `${JSON.stringify(reference, null, 2)}\n`, "utf8");
}

generateFixtures();
generateEbur128Reference();
process.stdout.write("[fixtures] 已生成 10 个分析夹具与 ebur128 参考值。\n");
