import { describe, expect, it } from "vitest";
import { computePeakPyramid, peakDbInRange, readPeakColumns, selectPeakLevel } from "../../src/core/visual/peaks";
import {
  analyzeSpectrum,
  cellDb,
  colorForDb,
  computeSpectrogram,
  frameTimeSeconds,
  hzForBin,
} from "../../src/core/visual/spectrogram";
import {
  computeMeterSnapshot,
  computeMeterSnapshotAsync,
  channelPeakDb,
  momentaryLufs,
  shortTermLufs,
} from "../../src/core/visual/meter";
import {
  MAX_ZOOM,
  computeVisibleRange,
  createVisualizationState,
  formatHz,
  formatTime,
  hasSelection,
  normalizeSelection,
  sampleInSelection,
  zoomAtAnchor,
} from "../../src/core/visual/types";

const SAMPLE_RATE = 48000;

/**
 * 生成正弦。
 *
 * @param hz 频率
 * @param seconds 时长
 * @param amplitude 幅度
 * @returns 声道
 */
function sine(hz: number, seconds: number, amplitude = 0.5): Float32Array {
  const length = Math.floor(SAMPLE_RATE * seconds);
  const samples = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    samples[i] = amplitude * Math.sin((2 * Math.PI * hz * i) / SAMPLE_RATE);
  }
  return samples;
}

describe("波形峰值金字塔", () => {
  it("多级缓存可读取峰值列，峰值位置正确", () => {
    const signal = sine(1000, 0.2, 0.8);
    const pyramid = computePeakPyramid([signal, signal.slice()], SAMPLE_RATE);
    expect(pyramid.length).toBe(signal.length);
    expect(pyramid.channelCount).toBe(2);
    expect(pyramid.levels.length).toBeGreaterThan(1);
    expect(pyramid.maxAbs).toBeCloseTo(0.8, 2);
    const columns = readPeakColumns(pyramid, 0, 0, signal.length, 100);
    expect(columns.max.length).toBe(100);
    const max = Math.max(...columns.max);
    expect(max).toBeCloseTo(0.8, 1);
    const min = Math.min(...columns.min);
    expect(min).toBeCloseTo(-0.8, 1);
    expect(selectPeakLevel(pyramid, 10000)).toBeGreaterThan(0);
    expect(peakDbInRange([signal], 0, signal.length)).toBeCloseTo(-1.94, 0);
  });

  it("空音频与零区间安全", () => {
    const pyramid = computePeakPyramid([], SAMPLE_RATE);
    expect(pyramid.levels).toHaveLength(0);
    const columns = readPeakColumns(pyramid, 0, 0, 0, 10);
    expect(columns.max).toHaveLength(10);
    expect(peakDbInRange([new Float32Array(10)], 0, 10)).toBe(-120);
  });
});

describe("STFT 频谱图", () => {
  it("1kHz 测试音在对应频点出现峰值", () => {
    const signal = sine(1000, 0.2, 0.9);
    const data = computeSpectrogram(signal, SAMPLE_RATE, { fftSize: 2048, hopSize: 512 });
    expect(data.fftSize).toBe(2048);
    expect(data.binCount).toBe(1025);
    expect(data.frameCount).toBeGreaterThan(0);
    let peakBin = 0;
    let peakDb = -Infinity;
    for (let bin = 0; bin < data.binCount; bin += 1) {
      const db = cellDb(data, Math.floor(data.frameCount / 2), bin);
      if (db > peakDb) {
        peakDb = db;
        peakBin = bin;
      }
    }
    const peakHz = hzForBin(peakBin, data.fftSize, data.sampleRate);
    expect(Math.abs(peakHz - 1000)).toBeLessThanOrEqual(50);
    expect(peakDb).toBeGreaterThan(-20);
    expect(frameTimeSeconds(data, 0)).toBeGreaterThanOrEqual(0);
  });

  it("频谱分析器与色图", () => {
    const signal = sine(2000, 0.1, 0.5);
    const values = analyzeSpectrum(signal, signal.length / 2, 4096);
    let peakBin = 0;
    for (let bin = 1; bin < values.length; bin += 1) {
      if ((values[bin] ?? -Infinity) > (values[peakBin] ?? -Infinity)) {
        peakBin = bin;
      }
    }
    const peakHz = hzForBin(peakBin, 4096, SAMPLE_RATE);
    expect(Math.abs(peakHz - 2000)).toBeLessThanOrEqual(30);
    const low = colorForDb(-100, -100, 0, "magma");
    const high = colorForDb(0, -100, 0, "magma");
    expect(high[0]).toBeGreaterThan(low[0]);
    const viridis = colorForDb(0, -100, 0, "viridis");
    expect(viridis.every((value) => value >= 0 && value <= 255)).toBe(true);
  });

  it("冰蓝频谱按强度增亮，超出显示范围时稳定映射到两端", () => {
    expect(colorForDb(-200, -100, 0, "ice")).toEqual([7, 9, 26]);
    expect(colorForDb(50, -100, 0, "ice")).toEqual([230, 255, 255]);
    let previous = -1;
    for (let db = -100; db <= 0; db++) {
      const [red, green, blue] = colorForDb(db, -100, 0, "ice");
      const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
      expect(luminance).toBeGreaterThan(previous);
      previous = luminance;
    }
  });
});

describe("电平与响度表", () => {
  it("峰值与 RMS 来自真实采样", () => {
    const signal = sine(1000, 0.5, 0.5);
    const peaks = channelPeakDb([signal]);
    expect(peaks[0]).toBeCloseTo(-6.02, 1);
    const snapshot = computeMeterSnapshot([signal], SAMPLE_RATE, signal.length);
    expect(snapshot.peakDb[0]).toBeCloseTo(-6.02, 1);
    expect(Number.isFinite(snapshot.lufsM)).toBe(true);
    expect(Number.isFinite(snapshot.lufsS)).toBe(true);
    expect(snapshot.clipping).toBe(false);
  });

  it("分片快照与整段一致（跨扫描块边界）", async () => {
    const long = new Float32Array(1024 * 1024 + 17).fill(0.25);
    const sync = computeMeterSnapshot([long], SAMPLE_RATE, long.length);
    const asyncSnapshot = await computeMeterSnapshotAsync([long], SAMPLE_RATE, long.length);
    expect(asyncSnapshot.peakDb).toEqual(sync.peakDb);
    expect(asyncSnapshot.rmsDb).toEqual(sync.rmsDb);
    expect(asyncSnapshot.clipping).toBe(sync.clipping);
  });

  it("静音映射为 -120", () => {
    const silence = new Float32Array(SAMPLE_RATE);
    expect(channelPeakDb([silence])[0]).toBe(-120);
    expect(momentaryLufs([silence], SAMPLE_RATE, silence.length)).toBe(-120);
    expect(shortTermLufs([silence], SAMPLE_RATE, silence.length)).toBe(-120);
  });
});

describe("可视化状态", () => {
  it("选区排序与裁剪", () => {
    const selection = normalizeSelection(500, 100, 400);
    expect(selection).toEqual({ startSample: 100, endSample: 400 });
    expect(hasSelection(1, 2)).toBe(true);
    expect(hasSelection(2, 2)).toBe(false);
    expect(sampleInSelection(5, 1, 10)).toBe(true);
    expect(sampleInSelection(10, 1, 10)).toBe(false);
  });

  it("缩放后可见范围随滚动变化", () => {
    const full = computeVisibleRange(48000, 1, 0, 800);
    expect(full).toEqual({ startSample: 0, endSample: 48000 });
    const zoomed = computeVisibleRange(48000, 2, 0, 800);
    expect(zoomed.endSample - zoomed.startSample).toBe(24000);
    const scrolled = computeVisibleRange(48000, 2, 800, 800);
    expect(scrolled.startSample).toBeGreaterThan(0);
  });

  it("锚点缩放保持锚点位置，且限制 1–64×", () => {
    const state = { ...createVisualizationState(48000), zoom: 1, scrollPx: 0 };
    const next = zoomAtAnchor(state, 2, 0.5, 48000, 800);
    expect(next.zoom).toBe(2);
    const visible = computeVisibleRange(48000, next.zoom, next.scrollPx, 800);
    expect(visible.startSample).toBeCloseTo(12000, -2);
    const max = zoomAtAnchor({ ...state, zoom: MAX_ZOOM }, 2, 0.5, 48000, 800);
    expect(max.zoom).toBe(MAX_ZOOM);
  });

  it("时间与频率格式化", () => {
    expect(formatTime(48000, 48000)).toBe("0:01.000");
    expect(formatTime(0, 0)).toBe("0:00.000");
    expect(formatHz(20)).toBe("20 Hz");
    expect(formatHz(1000)).toBe("1.00 kHz");
    expect(formatHz(Number.NaN)).toBe("—");
  });
});
