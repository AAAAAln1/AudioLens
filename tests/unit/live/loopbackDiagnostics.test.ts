import { describe, expect, it } from "vitest";
import { diagnose, diagnosticPreview, fromNativeSnapshot } from "../../../src/core/live/diagnostics";
import type { NativeSnapshotView } from "../../../src/core/live/diagnosticsAdapters";

const base: NativeSnapshotView = {
  mode: "loopback",
  state: "running",
  sessionId: "PRIVATE-session",
  epoch: 1,
  revision: 3,
  recording: "off",
  emergency: false,
  params: { mute: 0, send0: 100 },
  inputId: "PRIVATE-source",
  outputId: "PRIVATE-source",
  outputSuppressed: true,
  micId: null,
  micGainDb: 6,
  rate: 48000,
  inputRate: 44100,
  inputChannels: 2,
  inputPeriodFrames: 441,
  periodFrames: 480,
  bufferFrames: 960,
  callbacks: 42,
  levels: [
    [0, 1],
    [0.5, 0],
    [0, 0.1],
  ],
};
const read = (changes: Partial<NativeSnapshotView>) => fromNativeSnapshot({ ...base, ...changes }, 100);

describe("原生回环诊断", () => {
  it("同端点保留数字测点，不能推断录制、开麦或物理输出", () => {
    const input = read({});
    expect(input.levels).toEqual({ observedAt: 100, before: 0, after: 20 * Math.log10(0.5), output: -20 });
    expect(input.activeOutput).toBeUndefined();
    expect(input.monitoring).toBeUndefined();
    const report = diagnose(input);
    expect(report.firstFault).toBeNull();
    expect(report.issues.map((issue) => issue.reasonCode)).toEqual(["LOOPBACK_SUPPRESSED"]);
    expect(report.hops[1]?.reason).toContain("原声仍由原应用输出");
    expect(diagnosticPreview(input)).not.toMatch(/PRIVATE|开发隔离|麦克风|micGainDb|录制中|页面监听关闭/);
  });

  it("第二端点和麦克风混入独立，混合电平不能证明物理可听", () => {
    const input = read({ outputId: "PRIVATE-target", outputSuppressed: false, micId: "PRIVATE-mic", micGainDb: -3 });
    expect(input).toMatchObject({ monitoring: true, bus: 0, sendPercent: 100 });
    const report = diagnose(input);
    expect(report.issues).toEqual([]);
    expect(report.hops[5]?.reasonCode).toBe("DEVICE_UNKNOWN");
    expect(report.hops[1]?.observations).toContainEqual(
      expect.objectContaining({
        reasonCode: "LOOPBACK_MIC",
        evidence: { micMixed: true, micGainDb: -3 },
      }),
    );
    expect(diagnosticPreview(input)).toContain("第二个播放端点");
    expect(diagnosticPreview(input)).not.toMatch(/PRIVATE|物理已听到/);
  });

  it("缺测、矛盾或就绪状态不沿用采集与输出结论", () => {
    for (const changes of [{ inputId: null }, { outputSuppressed: false }, { outputId: "" }]) {
      const input = read(changes);
      expect(input.outputSuppressed).toBeUndefined();
      expect(diagnose(input).activeOutput).toBeNull();
    }
    expect(diagnosticPreview(read({ state: "ready", micId: "PRIVATE-mic" }))).not.toMatch(/正在回环|麦克风|PRIVATE/);
    expect(diagnosticPreview(read({ micId: "  " }))).not.toContain("麦克风");
    expect(read({ micId: "PRIVATE-mic", micGainDb: NaN }).micGainDb).toBeUndefined();
  });
});
