import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createDefaultState } from "../../src/core/params/defaults";
import type { ParamState } from "../../src/core/params/types";
import { computeFingerprint, process, STAGE_NAMES } from "../../src/core/process/chain";
import { validateProcessingResult } from "../../src/core/process/validate";

const SAMPLE_RATE = 48000;
const BASELINE_PATH = path.resolve("tests/fixtures/expected/process-fingerprints.json");

/** 生成测试信号（双声道）。 */
function testSignal(seconds = 0.3, withClicks = false): Float32Array[] {
  const length = Math.floor(seconds * SAMPLE_RATE);
  const left = new Float32Array(length);
  const right = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    left[i] =
      0.2 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE) + 0.05 * Math.sin((2 * Math.PI * 880 * i) / SAMPLE_RATE);
    right[i] = 0.18 * Math.sin((2 * Math.PI * 440 * i) / SAMPLE_RATE);
  }
  if (withClicks) {
    for (let i = 0; i < length; i += 4800) {
      left[i] = (left[i] ?? 0) + 0.5;
      right[i] = (right[i] ?? 0) + 0.5;
    }
  }
  return [left, right];
}

/** 构造合法但故意写坏参数的状态。 */
function brokenParams(): ParamState {
  const state = createDefaultState();
  state["eq.iterations"] = { value: 99, source: "user", reason: null };
  return state;
}

interface BaselineCase {
  sampleRate: number;
  fingerprint: string;
}

interface BaselineFile {
  schemaVersion: 1;
  cases: Record<string, BaselineCase>;
}

/**
 * 读取或生成指纹基线。
 *
 * @param cases 当前计算的指纹
 * @returns 基线
 */
function ensureBaseline(cases: Record<string, BaselineCase>): BaselineFile {
  if (fs.existsSync(BASELINE_PATH)) {
    return JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8")) as BaselineFile;
  }
  const baseline: BaselineFile = { schemaVersion: 1, cases };
  fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
  fs.writeFileSync(BASELINE_PATH, `${JSON.stringify(baseline, null, 2)}\n`, "utf8");
  return baseline;
}

describe("固定处理链", () => {
  it("阶段名称与顺序完全固定，输出合法", async () => {
    const result = await process(testSignal(), SAMPLE_RATE, createDefaultState());
    expect(result.stages.map((stage) => stage.name)).toEqual([...STAGE_NAMES]);
    expect(result.stages).toHaveLength(13);
    expect(result.samples[0]?.length).toBe(14400);
    expect(result.deterministicFingerprint).toMatch(/^[0-9a-f]{16}$/);
    expect(result.metricsBefore.schemaVersion).toBe(1);
    expect(result.metricsAfter.schemaVersion).toBe(1);
    expect(result.warnings.some((warning) => warning.startsWith("PRE_GAIN_DB_"))).toBe(true);
    validateProcessingResult(result.samples, 14400);
  });

  it("同一输入、同一参数产生相同指纹", async () => {
    const params = createDefaultState();
    const first = await process(testSignal(), SAMPLE_RATE, params);
    const second = await process(testSignal(), SAMPLE_RATE, params);
    expect(second.deterministicFingerprint).toBe(first.deterministicFingerprint);
  });

  it("阶段回调按 13 个阶段递增", async () => {
    const events: Array<{ stageName: string; completedStages: number; totalStages: number }> = [];
    await process(testSignal(0.1), SAMPLE_RATE, createDefaultState(), undefined, (info) => {
      events.push({ ...info });
    });
    expect(events).toHaveLength(13);
    expect(events[0]?.completedStages).toBe(1);
    expect(events[12]?.completedStages).toBe(13);
    expect(events[12]?.totalStages).toBe(13);
    expect(events[12]?.stageName).toBe("输出前校验");
  });

  it("参数非法时拒绝处理", async () => {
    await expect(process(testSignal(0.05), SAMPLE_RATE, brokenParams())).rejects.toThrow();
  });

  it("开始前中止抛出 PROCESS_ABORTED", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(process(testSignal(0.05), SAMPLE_RATE, createDefaultState(), controller.signal)).rejects.toThrow(
      /中止|PROCESS_ABORTED/,
    );
  });

  it("确定性指纹基线与当前实现一致", async () => {
    const cases: Record<string, BaselineCase> = {};
    for (const [name, withClicks] of [
      ["sine-440-0.3s", false],
      ["clicks-0.3s", true],
    ] as const) {
      const result = await process(testSignal(0.3, withClicks), SAMPLE_RATE, createDefaultState());
      cases[name] = { sampleRate: SAMPLE_RATE, fingerprint: result.deterministicFingerprint };
    }
    const baseline = ensureBaseline(cases);
    for (const [name, entry] of Object.entries(baseline.cases)) {
      expect(cases[name]?.fingerprint).toBe(entry.fingerprint);
    }
  });

  it("computeFingerprint 对相同数据稳定、对不同数据不同", () => {
    const signal = testSignal(0.05);
    const first = computeFingerprint(signal);
    expect(computeFingerprint(signal)).toBe(first);
    const changed = signal[0]?.slice() ?? new Float32Array(0);
    changed[0] = (changed[0] ?? 0) + 0.01;
    expect(computeFingerprint([changed])).not.toBe(first);
  });
});

describe("输出合法性校验", () => {
  it("合法输出通过", () => {
    expect(() => validateProcessingResult([new Float32Array([0, 0.5, -1, 1])], 4)).not.toThrow();
  });

  it("NaN、长度不一致、越界与声道数非法时抛出", () => {
    expect(() => validateProcessingResult([new Float32Array([0, Number.NaN])], 2)).toThrow();
    expect(() => validateProcessingResult([new Float32Array([0, 0.5])], 3)).toThrow();
    expect(() => validateProcessingResult([new Float32Array([0, 1.5])], 2)).toThrow();
    expect(() => validateProcessingResult([], 2)).toThrow();
    expect(() =>
      validateProcessingResult([new Float32Array(2), new Float32Array(2), new Float32Array(2)], 2),
    ).toThrow();
  });
});
