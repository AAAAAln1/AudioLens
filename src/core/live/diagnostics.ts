import { validateGraph, type Graph } from "./protocol";

export type Hop = "route" | "source" | "before" | "after" | "bus" | "endpoint";
export type DiagnosticState = "ok" | "fault" | "unknown" | "inactive";
export type Level = number | "silence";
/** 同一目标路径的一次只读采样。时间使用宿主单调毫秒，缺测字段省略。 */
export interface DiagnosticInput {
  surface: "W" | "N";
  observedAt: number;
  epoch?: number;
  revision?: number;
  sessionId?: string;
  applicationId?: string;
  desiredOutput?: string;
  activeOutput?: string;
  /** W 只接受本页的选择和 AudioContext 回读，不消费系统物理端点字段。 */
  pageSink?: {
    selected?: string;
    actual?: string;
    suspended?: boolean;
    error?: "PERMISSION_DENIED" | "API_ERROR" | "DEVICE_BUSY" | "DEVICE_LOST";
  };
  rate?: number;
  periodFrames?: number;
  bufferFrames?: number;
  callbacks?: number;
  /** N 的应用实际发送端和预期入口，不能用默认设备或意图代替实际发送端。 */
  sentTo?: string;
  expectedEntry?: string;
  sessionMuted?: boolean;
  systemMuted?: boolean;
  virtualEntry?: boolean;
  playing?: boolean;
  paused?: boolean;
  ended?: boolean;
  outputSuppressed?: boolean;
  loopback?: boolean;
  micMixed?: boolean;
  micGainDb?: number;
  track?: boolean;
  sourcePresent?: boolean;
  sourceMuted?: boolean;
  silenceMode?: boolean;
  /** 只传本次目标路径的实际子图，不能传期望图或其他总线的旁支。 */
  graph?: Graph;
  parallelPaths?: boolean;
  duplicateCompensation?: boolean;
  enhancer?: "installed" | "in-chain" | "outside";
  bypass?: boolean;
  channelMuted?: boolean;
  faderDb?: number;
  sendPercent?: number;
  soloExcluded?: boolean;
  busMuted?: boolean;
  emergency?: boolean;
  monitoring?: boolean;
  bus?: 0 | 1 | 2;
  levels?: { observedAt: number; before?: Level; after?: Level; preLimiter?: Level; output?: Level };
  clockAdvancing?: boolean;
  endpointMuted?: boolean;
  physicalOpen?: boolean;
  formatReadable?: boolean;
  channelsSupported?: boolean;
  exclusiveBusy?: boolean;
  errors?: Partial<
    Record<
      Hop,
      | "PERMISSION_DENIED"
      | "API_ERROR"
      | "DEVICE_BUSY"
      | "DEVICE_LOST"
      | "OVERLOAD"
      | "INCOMPLETE_SESSION"
      | "PLAYBACK_FAULT"
    >
  >;
}

// 原因和下一步随结论返回，命令行无需加载 Vue。所有文本均来自固定字典。
const messages = {
  OK: ["已观测到正常状态", "继续核对下一跳。"],
  UNKNOWN: ["无数据", "取得当前测点的读数后重查。"],
  PATH_UNKNOWN: ["路径未确认", "核对应用实际输出与预期入口。"],
  SYSTEM_UNKNOWN: ["页面无法核验系统路径", "在本机核对应用路由、音量和实际物理设备。"],
  STALE: ["表头已过期或时间不符", "等待当前通道的新读数后重查。"],
  PERMISSION_DENIED: ["无权读取", "检查该项权限或选择已授权设备。"],
  API_ERROR: ["读取接口异常", "重新获取快照并核对接口状态。"],
  DEVICE_BUSY: ["设备被占用", "确认占用来源，关闭独占占用后重试。"],
  DEVICE_LOST: ["设备已断开", "重新连接并确认目标设备。"],
  OVERLOAD: ["音频处理过载", "降低处理负载后重新启动该路径。"],
  WRONG_DESTINATION: ["应用送往其他端点", "核对应用专属输出，选择预期入口后重查。"],
  SESSION_MUTED: ["应用会话静音", "检查系统音量混合器中该应用的静音状态。"],
  SYSTEM_MUTED: ["系统静音", "确认安全音量后检查系统主静音。"],
  PLAYING: ["音源正在播放", "对照处理前后及节目总线表头，核对当前片段是否有信号。"],
  LOOPBACK: ["正在回环采集播放端点，原声仍由原应用输出", "本引擎的静音只影响处理路径。请在原应用核对原声音量。"],
  LOOPBACK_MIC: ["麦克风已开启并混入回环", "表头显示混合信号，无法单独确认麦克风是否有声。"],
  LOOPBACK_SUPPRESSED: ["回环处理声不输出到设备", "仍可处理和录制，请单独核对录制状态。原声仍由原应用输出。"],
  LOOPBACK_SECONDARY: ["回环处理声的目标是第二个播放端点", "请在本机核对设备和音量，数字电平不能证明物理可听。"],
  LOOPBACK_UNKNOWN: ["回环处理声去向未确认", "请核对播放端点和处理声输出设置。"],
  PAUSED: ["播放器已暂停", "继续播放有声片段后重查。"],
  ENDED: ["播放已结束", "从头播放或定位到有声片段后重查。"],
  INCOMPLETE_SESSION: ["播放会话不完整", "重新选择演示源或本地文件，开始播放后复测。"],
  PLAYBACK_FAULT: ["播放发生错误", "重新选择音源并播放，若仍失败请检查播放会话。"],
  OUTPUT_SUPPRESSED: [
    "开发隔离已禁用设备输出",
    "总线表头仍可用。需要试听时，请在非隔离环境确认输出设备和安全音量后复测。",
  ],
  NO_TRACK: ["共享源缺少音轨", "重新选择标签页并勾选共享音频。"],
  NO_SOURCE: ["当前通道没有音源", "选择演示源或本地文件。"],
  SOURCE_MUTED: ["音源静音", "检查播放器音量与音轨开关。"],
  SILENCE_MODE: ["引擎主动数字静音", "当前模式只提交数字零。请选择演示源或本地文件播放后重查。"],
  VIRTUAL_MISSING: ["虚拟入口缺失", "检查虚拟线的播放端和对应采集端。"],
  ROUTE_CYCLE: ["音频图已确认回送环", "断开回送边，分离输入与输出路径后重查。"],
  GRAPH_UNKNOWN: ["无法核验回送环", "核对目标路径的节点和连线，再读取实际音频图。"],
  PARALLEL: ["原声与处理声并行", "检查原声直放和返听，只保留目标路径。"],
  DUPLICATE: ["设备补偿重复", "逐项旁路重复补偿并复听。"],
  ENHANCER: ["已确认串联其他增强器", "逐项旁路增强效果并复测，核对音色变化。"],
  EXTERNAL_UNKNOWN: ["外部处理待排查", "仅安装不能证明冲突，可逐项旁路效果并复测。"],
  BYPASS: ["增强已旁路，仍可直通", "需要增强时检查旁路开关。"],
  SILENCE: ["本窗口无信号", "播放持续有声片段，对照相邻测点后重查。"],
  CHANNEL_MUTED: ["通道静音", "检查选中通道的静音键。"],
  NO_SEND: ["目标发送为零", "核对该通道到目标总线的发送量。"],
  SOLO: ["被其他通道独听排除", "检查耳机总线上的独听选择。"],
  BUS_MUTED: ["目标总线静音", "核对该总线的静音开关。"],
  EMERGENCY: ["紧急静音生效", "先确认所有受控输出安全，再由本机用户决定是否解除。"],
  MONITOR_OFF: ["页面监听关闭", "先佩戴耳机并确认音量，再手动选择切听总线。"],
  CLOCK_STOPPED: ["音频时钟停滞", "检查音频上下文或引擎是否挂起，再复测时钟。"],
  SUSPENDED: ["页面音频上下文挂起", "点击播放恢复页面音频，再从头重查。"],
  ENDPOINT_MUTED: ["物理端点静音", "核对设备静音键及音量。"],
  DEVICE_UNKNOWN: [
    "物理输出设备状态未知",
    "请在本机核对实际设备、连接和音量。数字电平和回调次数无法确认设备是否发声。",
  ],
  NOT_OPEN: ["物理端点未打开", "重新选择可用的物理输出并确认。"],
  WRONG_OUTPUT: ["实际输出与目标不同", "核对已打开端点与手选目标。"],
  FORMAT: ["无法读取混音格式", "重新选择设备并读回实际混音格式。"],
  CHANNELS: ["声道布局不支持", "手动选择设备支持的声道和格式后重试。"],
} as const;
export type ReasonCode = keyof typeof messages;
export interface Finding {
  hop: Hop;
  observedAt: number | null;
  state: DiagnosticState;
  reasonCode: ReasonCode;
  reason: string;
  nextAction: string;
  evidence: Record<string, number | boolean | string>;
}
const counter = (n?: number) => (Number.isSafeInteger(n) && n! >= 0 ? n! : null);
const time = (n: number) => (Number.isFinite(n) && n >= 0 ? n : null);

/** 只投影已知标量，不把输入对象、路径、错误文本或原始标识带入报告。 */
export function diagnose(input: Readonly<DiagnosticInput>) {
  const native = input.surface === "N";
  const now = time(input.observedAt);
  const ids = new Map<string, string>();
  function endpoint(id?: string) {
    if (typeof id !== "string" || !id.trim()) return null;
    if (!ids.has(id)) ids.set(id, `端点${ids.size + 1}`);
    return ids.get(id)!;
  }
  const desiredOutput = endpoint(native ? input.desiredOutput : input.pageSink?.selected);
  const activeOutput = endpoint(native ? input.activeOutput : input.pageSink?.actual);
  const checks: Finding[] = [];
  let hop: Hop = "route";
  function add(state: DiagnosticState, code: ReasonCode, evidence: Finding["evidence"] = {}, at = now) {
    const [reason, nextAction] = messages[code];
    checks.push({
      hop,
      state,
      observedAt: at,
      reasonCode: code,
      reason,
      nextAction,
      evidence: Object.keys(evidence).length ? evidence : { observation: code },
    });
  }
  function start(key: Hop) {
    hop = key;
    if (!native && key === "route") return;
    const error = !native && key === "endpoint" ? input.pageSink?.error : input.errors?.[key];
    switch (error) {
      case "PERMISSION_DENIED":
      case "API_ERROR":
        add("unknown", error, { error });
        break;
      case "DEVICE_BUSY":
      case "DEVICE_LOST":
      case "INCOMPLETE_SESSION":
      case "PLAYBACK_FAULT":
      case "OVERLOAD":
        add("fault", error, { error });
    }
  }
  function flag(key: keyof DiagnosticInput, code: ReasonCode, state: DiagnosticState = "inactive", bad = true) {
    const value = input[key];
    if (typeof value === "boolean") add(value === bad ? state : "ok", value === bad ? code : "OK", { [key]: value });
  }
  // 窗口静音只描述测点，不把一次零值当作掉线或持续十秒的无声警报。
  function meter(key: "before" | "after" | "preLimiter" | "output") {
    const sample = input.levels;
    const level = sample?.[key];
    if (!sample || (level !== "silence" && !Number.isFinite(level))) {
      add("unknown", "UNKNOWN", { tap: key }, null);
      return;
    }
    const at = time(sample.observedAt);
    if (now === null || at === null || now < at || now - at >= 500) add("unknown", "STALE", { tap: key }, at);
    else if (level === "silence") add("inactive", "SILENCE", { tap: key, signal: "silence" }, at);
    else add("ok", "OK", { tap: key, levelDb: level! }, at);
  }
  start("route");
  if (native) {
    const sent = endpoint(input.sentTo),
      expected = endpoint(input.expectedEntry);
    if (sent && expected) {
      const match = sent === expected;
      add(match ? "ok" : "fault", match ? "OK" : "WRONG_DESTINATION", { sent, expected });
    } else add("unknown", "PATH_UNKNOWN");
    flag("sessionMuted", "SESSION_MUTED");
    flag("systemMuted", "SYSTEM_MUTED");
  } else add("unknown", "SYSTEM_UNKNOWN");

  start("source");
  const loopback = native && input.loopback === true;
  if (loopback && input.sourcePresent === true) {
    add("ok", "LOOPBACK", { loopback: true });
    if (input.micMixed === true) {
      const evidence: Finding["evidence"] = { micMixed: true };
      if (Number.isFinite(input.micGainDb)) evidence.micGainDb = input.micGainDb!;
      add("ok", "LOOPBACK_MIC", evidence);
    }
  }
  if (native && input.playing === true) add("ok", "PLAYING", { playing: true });
  flag("paused", "PAUSED");
  if (native) flag("ended", "ENDED");
  flag("track", "NO_TRACK", "fault", false);
  if (native) flag("virtualEntry", "VIRTUAL_MISSING", "fault", false);
  flag("sourcePresent", "NO_SOURCE", "inactive", false);
  if (native) flag("silenceMode", "SILENCE_MODE");
  flag("sourceMuted", "SOURCE_MUTED");
  const sourceObserved = checks.some((c) => c.hop === "source");
  if (input.graph) {
    try {
      validateGraph(input.graph);
      add("ok", "OK", { graphCycle: false });
    } catch (error) {
      if (error instanceof Error && error.message === "ROUTE_CYCLE") add("fault", "ROUTE_CYCLE", { graphCycle: true });
      else add("unknown", "GRAPH_UNKNOWN");
    }
  }
  flag("parallelPaths", "PARALLEL", "fault");
  if (!sourceObserved) add("unknown", "UNKNOWN", {}, null);
  start("before");
  meter("before");
  start("after");
  flag("duplicateCompensation", "DUPLICATE", "fault");
  flag("bypass", "BYPASS", "ok");
  meter("after");
  start("bus");
  if (input.bus === 0 || input.bus === 1 || input.bus === 2) add("ok", "OK", { bus: input.bus });
  flag("channelMuted", "CHANNEL_MUTED");
  if (Number.isFinite(input.faderDb)) add("ok", "OK", { faderDb: input.faderDb! });
  const send = input.sendPercent;
  if (typeof send === "number" && send >= 0 && send <= 100)
    add(send ? "ok" : "inactive", send ? "OK" : "NO_SEND", { sendPercent: send });
  flag("soloExcluded", "SOLO");
  flag("busMuted", "BUS_MUTED");
  flag("emergency", "EMERGENCY");
  flag("monitoring", "MONITOR_OFF", "inactive", false);
  meter("preLimiter");
  meter("output");
  start("endpoint");
  if (native) flag("clockAdvancing", "CLOCK_STOPPED", "fault", false);
  else if (input.pageSink?.suspended === true) add("fault", "SUSPENDED", { suspended: true });
  if (activeOutput) add("ok", "OK", { activeOutput });
  if (desiredOutput && activeOutput && desiredOutput !== activeOutput)
    add("fault", "WRONG_OUTPUT", { desiredOutput, activeOutput });
  if (native) {
    if (!loopback) flag("outputSuppressed", "OUTPUT_SUPPRESSED");
    else if (input.outputSuppressed === true) add("inactive", "LOOPBACK_SUPPRESSED", { outputSuppressed: true });
    else if (input.outputSuppressed === false) add("ok", "LOOPBACK_SECONDARY", { outputSuppressed: false });
    else add("unknown", "LOOPBACK_UNKNOWN");
    for (const key of ["rate", "periodFrames", "bufferFrames", "callbacks"] as const) {
      const value = counter(input[key]);
      if (value !== null && value > 0) add("ok", "OK", { [key]: value });
    }
    flag("exclusiveBusy", "DEVICE_BUSY", "fault");
    flag("formatReadable", "FORMAT", "fault", false);
    flag("channelsSupported", "CHANNELS", "fault", false);
    flag("endpointMuted", "ENDPOINT_MUTED");
    if (typeof input.physicalOpen !== "boolean") add("unknown", "DEVICE_UNKNOWN");
    else flag("physicalOpen", "NOT_OPEN", "fault", false);
    if (input.enhancer === "in-chain") add("fault", "ENHANCER");
    else if (input.enhancer === "outside") add("ok", "OK", { enhancerOutside: true });
    else add("unknown", "EXTERNAL_UNKNOWN");
  } else add("unknown", "SYSTEM_UNKNOWN");

  // 同跳保留所有观测，故障和主动阻断优先于缺测。重查不继承上次结论。
  const order: Hop[] = ["route", "source", "before", "after", "bus", "endpoint"];
  const issues: Finding[] = [];
  const hops = order.map((key) => {
    const observations = checks.filter((c) => c.hop === key);
    // 接口错误和状态位可能印证同一次占用。合并原因，但保留每个测点的独立证据。
    const blockers = observations.filter((c, i) => {
      if (c.state !== "fault" && c.state !== "inactive") return false;
      return c.reasonCode === "SILENCE" || observations.findIndex((other) => other.reasonCode === c.reasonCode) === i;
    });
    issues.push(...blockers);
    const primary = blockers[0] ?? observations.find((c) => c.state === "unknown") ?? observations[0]!;
    return { ...primary, observations };
  });
  return {
    surface: native ? ("N" as const) : ("W" as const),
    observedAt: now,
    epoch: counter(input.epoch),
    revision: counter(input.revision),
    session: input.sessionId ? "会话1" : null,
    application: native && input.applicationId ? "应用1" : null,
    desiredOutput,
    activeOutput,
    hops,
    firstIssue: issues[0] ?? null,
    issues,
    firstFault: issues.find((c) => c.state === "fault") ?? null,
  };
}
export type DiagnosticReport = ReturnType<typeof diagnose>;
export function diagnosticPreview(input: DiagnosticInput) {
  return JSON.stringify(diagnose(input), null, 2);
}
export { fromWebSession, fromNativeSnapshot, shortDeviceId } from "./diagnosticsAdapters";
