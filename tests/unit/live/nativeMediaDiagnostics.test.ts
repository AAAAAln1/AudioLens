import { describe, expect, it } from "vitest";
import { diagnose, diagnosticPreview, fromNativeSnapshot } from "../../../src/core/live/diagnostics";
import type { NativePlayback, NativeSnapshotView } from "../../../src/core/live/diagnosticsAdapters";

const playback: NativePlayback = {
  version: 2,
  source: "demo",
  state: "playing",
  position: "480",
  duration: "960",
  loop: false,
  appliedFrame: "9007199254740993",
  underruns: 3,
  outputSuppressed: false,
  error: null,
};
const snapshot: NativeSnapshotView = {
  sessionId: "PRIVATE-session",
  epoch: 1,
  revision: 5,
  recording: "off",
  emergency: false,
  params: { mute: 0, send0: 100 },
  state: "running",
  mode: "playback",
  inputId: null,
  outputId: "PRIVATE-output",
  rate: 48000,
  callbacks: 100,
  periodFrames: 480,
  bufferFrames: 960,
  levels: [
    [0, 1, 1, 1],
    [0.5, 0, 1, 1],
    [0, 0.1, 1, 1],
  ],
  playback,
};
const report = (s: NativeSnapshotView) => diagnose(fromNativeSnapshot(s, 100));

describe("F06 / OUT05 原生媒体只读诊断", () => {
  it.each(["demo", "file"] as const)("%s 有源无需输入设备，按监听相同的左右 RMS 取值", (source) => {
    const s = { ...snapshot, playback: { ...playback, source, position: playback.duration, loop: true } };
    const before = structuredClone(s);
    const input = fromNativeSnapshot(s, 100);
    expect(input).toMatchObject({ sourcePresent: true, bus: 0, paused: false, sendPercent: 100 });
    expect(input.levels).toEqual({ observedAt: 100, before: 0, after: 20 * Math.log10(0.5), output: -20 });
    const result = diagnose(input);
    expect(result.issues).toEqual([]);
    expect(result.hops[1]?.reasonCode).toBe("PLAYING");
    expect(result.hops[5]).toMatchObject({ state: "unknown", reasonCode: "DEVICE_UNKNOWN" });
    expect(input.physicalOpen).toBeUndefined();
    expect(diagnosticPreview(input)).not.toMatch(/PRIVATE|9007199254740993/);
    expect(s).toEqual(before);
  });

  it.each([
    ["paused", null, "PAUSED", "inactive"],
    ["ended", null, "ENDED", "inactive"],
    ["faulted", "OVERLOAD", "OVERLOAD", "fault"],
    ["faulted", "INCOMPLETE_SESSION", "INCOMPLETE_SESSION", "fault"],
    ["faulted", null, "PLAYBACK_FAULT", "fault"],
  ] as const)("%s / %s 优先于下游阻断", (state, error, reasonCode, severity) => {
    const result = report({
      ...snapshot,
      playback: { ...playback, state, error, outputSuppressed: true },
      emergency: true,
      params: { mute: 1, send0: 0 },
    });
    expect(result.firstIssue).toMatchObject({ hop: "source", reasonCode, state: severity });
    expect(result.issues.map((i) => i.reasonCode)).toEqual([
      reasonCode,
      "CHANNEL_MUTED",
      "NO_SEND",
      "EMERGENCY",
      "OUTPUT_SUPPRESSED",
    ]);
    for (const item of result.issues) expect(item.nextAction).toMatch(/[\u4e00-\u9fff]/);
    expect(report(snapshot).firstIssue).toBeNull();
  });

  it("开发隔离只阻断设备提交，保留数字总线和物理设备未知证据", () => {
    const result = report({ ...snapshot, playback: { ...playback, outputSuppressed: true } });
    expect(result.firstIssue).toMatchObject({ hop: "endpoint", state: "inactive", reasonCode: "OUTPUT_SUPPRESSED" });
    expect(result.hops[4]?.observations).toContainEqual(
      expect.objectContaining({ evidence: { tap: "output", levelDb: -20 } }),
    );
    expect(result.hops[5]?.observations.some((o) => o.reasonCode === "DEVICE_UNKNOWN")).toBe(true);
    expect(result.firstFault).toBeNull();
  });

  it("无源、旧静默模式和丢失播放观测分别处理", () => {
    const { playback: media, levels, ...base } = snapshot;
    expect(media).toBeDefined();
    expect(levels).toBeDefined();
    const silent = { ...base, mode: "silence" } as const;
    expect(report(silent).issues.map((i) => i.reasonCode)).toEqual(["SILENCE_MODE"]);
    const empty = { ...playback, source: "none", state: "empty", position: "0", duration: "0" } as const;
    expect(report({ ...silent, playback: empty }).issues.map((i) => i.reasonCode)).toEqual([
      "NO_SOURCE",
      "SILENCE_MODE",
    ]);
    expect(report(base).hops[1]?.state).toBe("unknown");
  });

  it("缺测、非法读数与本窗口数字零分开，设备掉线不覆盖播放错误", () => {
    const result = report({
      ...snapshot,
      levels: [
        [0, 0, 0, 0],
        [-1, 0],
        [NaN, 1],
      ],
    });
    expect(result.issues.map((i) => i.reasonCode)).toEqual(["SILENCE"]);
    expect(result.hops[3]?.state).toBe("unknown");
    expect(report({ ...snapshot, levels: null }).issues).toEqual([]);
    const lost = report({
      ...snapshot,
      state: "degraded",
      playback: { ...playback, state: "faulted", error: "OVERLOAD" },
    });
    expect(lost.issues.map((i) => i.reasonCode)).toEqual(["OVERLOAD", "DEVICE_LOST"]);
  });
});
