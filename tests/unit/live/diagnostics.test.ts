import { describe, expect, expectTypeOf, it } from "vitest";
import type { LiveSession } from "../../../src/app/live/session";
import type { NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import type { Graph } from "../../../src/core/live/protocol";
import type { WebSessionView, NativeSnapshotView } from "../../../src/core/live/diagnosticsAdapters";
import {
  diagnose,
  diagnosticPreview,
  fromNativeSnapshot,
  fromWebSession,
  type DiagnosticInput,
  type ReasonCode,
} from "../../../src/core/live/diagnostics";

const native: DiagnosticInput = { surface: "N", observedAt: 1000 };
const web: DiagnosticInput = { surface: "W", observedAt: 1000 };
const cycle: Graph = {
  nodes: ["source", "sink"].map((id) => ({ id, channels: 2, latencyFrames: 0, bytes: 0 })),
  edges: [
    ["source", "sink"],
    ["sink", "source"],
  ],
  budgetBytes: 0,
};
const codes = (input: DiagnosticInput) => diagnose(input).issues.map((i) => i.reasonCode);
const cases: [string, Partial<DiagnosticInput>, ReasonCode[]][] = [
  ["暂停", { paused: true }, ["PAUSED"]],
  ["缺音轨", { track: false }, ["NO_TRACK"]],
  ["应用固定到其他输出", { expectedEntry: "a", sentTo: "b" }, ["WRONG_DESTINATION"]],
  ["虚拟线缺失", { virtualEntry: false }, ["VIRTUAL_MISSING"]],
  ["图已确认闭环", { graph: cycle }, ["ROUTE_CYCLE"]],
  ["系统静音", { systemMuted: true }, ["SYSTEM_MUTED"]],
  ["总线静音", { busMuted: true }, ["BUS_MUTED"]],
  ["设备独占", { exclusiveBusy: true }, ["DEVICE_BUSY"]],
  ["混音格式不可读", { formatReadable: false }, ["FORMAT"]],
  ["不可观测", {}, []],
  ["已安装", { enhancer: "installed" }, []],
  ["已安装但位于链外", { enhancer: "outside" }, []],
  ["应用会话静音", { sessionMuted: true }, ["SESSION_MUTED"]],
  ["端点不支持声道", { channelsSupported: false }, ["CHANNELS"]],
  ["上下游双故障", { track: false, exclusiveBusy: true }, ["NO_TRACK", "DEVICE_BUSY"]],
  [
    "多处异常",
    { endpointMuted: true, sessionMuted: true, sendPercent: 0, soloExcluded: true, busMuted: true },
    ["SESSION_MUTED", "NO_SEND", "SOLO", "BUS_MUTED", "ENDPOINT_MUTED"],
  ],
  [
    "听感异常",
    { parallelPaths: true, duplicateCompensation: true, enhancer: "in-chain" },
    ["PARALLEL", "DUPLICATE", "ENHANCER"],
  ],
  [
    "终端故障",
    { physicalOpen: false, clockAdvancing: false, desiredOutput: "a", activeOutput: "b" },
    ["CLOCK_STOPPED", "WRONG_OUTPUT", "NOT_OPEN"],
  ],
];

describe("OUT05 只读逐跳诊断", () => {
  it.each(cases)("%s", (_, fields, expected) => {
    const input = Object.freeze({ ...native, ...fields });
    const report = diagnose(input);
    expect(report.hops.map((h) => h.hop)).toEqual(["route", "source", "before", "after", "bus", "endpoint"]);
    expect(report.firstIssue?.reasonCode ?? null).toBe(expected[0] ?? null);
    expect(codes(input)).toEqual(expected);
    for (const row of report.hops) {
      expect(row.nextAction).toMatch(/[\u4e00-\u9fa5]/);
      expect(Object.keys(row.evidence).length).toBeGreaterThan(0);
      expect(row.observations).toHaveLength(row.observations.filter((o) => o.hop === row.hop).length);
    }
  });

  it("未知、无权、接口异常与明确静音分开；重查不保留旧结论", () => {
    expect(diagnose(native).hops.every((h) => h.state === "unknown")).toBe(true);
    const report = diagnose({
      ...native,
      errors: { route: "PERMISSION_DENIED", source: "API_ERROR" },
      levels: { observedAt: 995, before: "silence" },
      endpointMuted: true,
      formatReadable: false,
    });
    expect(report.hops.slice(0, 3).map((h) => [h.state, h.reasonCode])).toEqual([
      ["unknown", "PERMISSION_DENIED"],
      ["unknown", "API_ERROR"],
      ["inactive", "SILENCE"],
    ]);
    expect(report.firstIssue?.observedAt).toBe(995);
    expect(report.firstFault?.reasonCode).toBe("FORMAT");
    expect(diagnose({ ...native, endpointMuted: true }).firstIssue?.reasonCode).toBe("ENDPOINT_MUTED");
    expect(diagnose(native).firstIssue).toBeNull();
  });

  it("W 忽略系统层、虚拟线及外部增强器断言", () => {
    const report = diagnose({
      ...web,
      systemMuted: true,
      sessionMuted: true,
      sentTo: "x",
      expectedEntry: "y",
      virtualEntry: false,
      endpointMuted: true,
      physicalOpen: true,
      exclusiveBusy: true,
      formatReadable: false,
      channelsSupported: false,
      enhancer: "in-chain",
      applicationId: "private",
      desiredOutput: "x",
      activeOutput: "y",
      clockAdvancing: false,
      errors: { endpoint: "DEVICE_BUSY" },
    });
    expect(report.hops[0]?.state).toBe("unknown");
    expect(report.hops[5]?.state).toBe("unknown");
    expect(report.application).toBeNull();
    expect(report.issues).toEqual([]);
    expect(codes({ ...web, pageSink: { selected: "x", actual: "y" } })).toEqual(["WRONG_OUTPUT"]);
    expect(diagnose({ ...web, pageSink: { error: "PERMISSION_DENIED" } }).hops[5]?.reasonCode).toBe(
      "PERMISSION_DENIED",
    );
  });

  it("只识别真实闭环，拒绝以未知边或同名端点作为闭环依据", () => {
    const before = structuredClone(cycle);
    expect(codes({ ...web, graph: cycle })).toEqual(["ROUTE_CYCLE"]);
    expect(cycle).toEqual(before);
    expect(codes({ ...native, graph: { ...cycle, edges: [["source", "sink"]] } })).toEqual([]);
    const unknown = diagnose({ ...native, graph: { ...cycle, edges: [["source", "unknown"]] } });
    expect(unknown.hops[1]?.reasonCode).toBe("GRAPH_UNKNOWN");
    expect(unknown.issues).toEqual([]);
    const duplicate = { ...cycle, nodes: cycle.nodes.map((node) => ({ ...node, endpoint: "same" })) };
    expect(codes({ ...native, graph: duplicate })).toEqual([]);
  });

  it("相同占用合并，限幅前后静音证据各自保留", () => {
    const report = diagnose({
      ...native,
      exclusiveBusy: true,
      errors: { endpoint: "DEVICE_BUSY" },
      levels: { observedAt: 950, preLimiter: "silence", output: "silence" },
    });
    expect(report.issues.map((o) => o.reasonCode)).toEqual(["SILENCE", "SILENCE", "DEVICE_BUSY"]);
    expect(report.issues.slice(0, 2).map((o) => o.evidence.tap)).toEqual(["preLimiter", "output"]);
    expect(report.hops[5]?.observations.filter((o) => o.reasonCode === "DEVICE_BUSY")).toHaveLength(2);
  });

  it("不猜测外部冲突、路径、时钟或过期电平", () => {
    const report = diagnose({
      ...native,
      sentTo: "a",
      enhancer: "installed",
      levels: { observedAt: 500, before: "silence" },
    });
    expect(report.hops[0]?.reasonCode).toBe("PATH_UNKNOWN");
    expect(report.hops[2]?.reasonCode).toBe("STALE");
    expect(report.hops[5]?.observations.some((o) => o.reasonCode === "EXTERNAL_UNKNOWN")).toBe(true);
    for (const at of [1001, -1, NaN, Infinity])
      expect(codes({ ...web, levels: { observedAt: at, before: "silence" } })).toEqual([]);
    expect(
      codes({ ...web, levels: { observedAt: 501, before: NaN, after: Infinity, preLimiter: -25, output: "silence" } }),
    ).toEqual(["SILENCE"]);
  });

  it("报告内别名一致，预览只投影已知字段，不写入原图或设置", () => {
    const marker = "SECRET_PRIVATE_MARK";
    const input = {
      ...native,
      sessionId: marker,
      applicationId: marker,
      sentTo: marker,
      expectedEntry: marker,
      desiredOutput: marker,
      activeOutput: marker + "2",
      path: `C:\\${marker}`,
      credentials: marker,
      pcm: [marker],
      conversation: marker,
      graph: { name: marker },
      settings: { muted: false },
      errors: { endpoint: marker },
      levels: { observedAt: 990, before: marker, after: -23, name: marker },
    };
    const before = structuredClone(input);
    const json = diagnosticPreview(input as unknown as DiagnosticInput);
    expect(json).not.toContain(marker);
    expect(JSON.parse(json)).toMatchObject({
      session: "会话1",
      application: "应用1",
      desiredOutput: "端点1",
      activeOutput: "端点2",
    });
    expect(JSON.parse(json).hops[0].evidence).toEqual({ sent: "端点1", expected: "端点1" });
    expect(input).toEqual(before);
  });
});

const snapshot = {
  sessionId: "session",
  epoch: 2,
  revision: 8,
  state: "running",
  recording: "off",
  emergency: false,
  params: { level: -6, solo: 0, mute: 0, send0: 100, send1: 50, send2: 0, bypass: 1 },
} as const;
const silent = { signal: "silence", levelDb: null };
const meter = { channels: [silent, { signal: "signal", levelDb: -15 }] };
const session: WebSessionView = {
  getSnapshot: () => snapshot,
  selected: 0,
  current: { media: { paused: false, muted: false, volume: 1 } },
  mask: 3,
  channel: (i) => ({ solo: Number(i === 1) }),
  listening: 0,
  output: "sink",
  error: "",
  graph: { context: { state: "running", sinkId: "sink" } },
  lastRead: 950,
  reading: { selected: 0, mask: 3, meters: [meter, meter, { channels: [silent, silent] }] },
};

describe("OUT05 现有宿主适配器", () => {
  it("与真实接口结构兼容，N 没有快照时不虚构状态", () => {
    expectTypeOf<LiveSession>().toMatchTypeOf<WebSessionView>();
    expectTypeOf<NativeSnapshot>().toMatchTypeOf<NativeSnapshotView>();
    expect(diagnose(fromNativeSnapshot(undefined, 1)).hops.every((h) => h.state === "unknown")).toBe(true);
    const s = {
      ...snapshot,
      mode: "silence",
      rate: 48000,
      periodFrames: 128,
      bufferFrames: 256,
      outputId: "secret",
      inputId: null,
      frame: "9007199254740993",
      callbacks: 300,
      emergency: true,
    } as const;
    const report = diagnose(fromNativeSnapshot(s, 1000));
    expect(report).toMatchObject({ epoch: 2, revision: 8, activeOutput: "端点1" });
    expect(report.issues.map((o) => o.reasonCode)).toEqual(["SILENCE_MODE", "EMERGENCY"]);
    expect(report.hops[5]?.state).toBe("unknown");
    expect(report.hops[5]?.observations.map((row) => row.evidence)).toContainEqual({ callbacks: 300 });
    expect(report.hops[5]?.observations.some((row) => "clockAdvancing" in row.evidence)).toBe(false);
    expect(JSON.stringify(report)).not.toContain("secret");
  });

  it("独听只作用于耳机，节目表头不替代其他总线", () => {
    const input = fromWebSession(session, 1000);
    expect(input.levels).toEqual({ observedAt: 950, before: -15, after: -15, output: "silence" });
    expect(codes(input)).toEqual(["SILENCE"]);
    for (const [listening, issue] of [
      [1, "SOLO"],
      [2, "NO_SEND"],
      [-1, "MONITOR_OFF"],
    ] as const) {
      const changed = fromWebSession({ ...session, listening }, 1000);
      expect(changed.levels?.output).toBeUndefined();
      expect(codes(changed)).toEqual([issue]);
    }
    expect(fromWebSession({ ...session, mask: 1 }, 1000).levels).toBeUndefined();
    expect(fromWebSession({ ...session, selected: 1 }, 1000).levels).toBeUndefined();
    expect(codes(fromWebSession({ ...session, current: null }, 1000))).toEqual(["NO_SOURCE"]);
  });

  it("区分缺轨、结束、读取异常、暂停和上下文挂起", () => {
    const stream = (getAudioTracks: () => { readyState: string; enabled: boolean }[]) =>
      diagnose(fromWebSession({ ...session, current: { stream: { getAudioTracks } } }, 1000)).hops[1]?.reasonCode;
    expect(stream(() => [])).toBe("NO_TRACK");
    expect(stream(() => [{ readyState: "ended", enabled: false }])).toBe("DEVICE_LOST");
    expect(
      stream(() => {
        throw Error("secret");
      }),
    ).toBe("API_ERROR");
    const input = fromWebSession(
      {
        ...session,
        reading: null,
        current: { media: { paused: true, muted: true, volume: 1 } },
        graph: { context: { state: "suspended" } },
      },
      1200,
    );
    expect(codes(input)).toEqual(["PAUSED", "SOURCE_MUTED", "SUSPENDED"]);
  });
});
