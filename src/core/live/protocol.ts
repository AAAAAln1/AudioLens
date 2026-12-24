import { checked, defaults, type Patch } from "./parameters";

export const errors = {
  PERMISSION_DENIED: "未获授权，请重选音源或使用演示",
  DEVICE_BUSY: "设备被占用，请关闭占用后重试",
  DEVICE_LOST: "设备已断开，请重新选择并确认",
  UNSUPPORTED: "当前环境不支持，请使用兼容设备或浏览器",
  ROUTE_CYCLE: "发现回送环，请移除重复路径",
  REVISION_CONFLICT: "状态已更新，请刷新后重试",
  INVALID_PARAM: "参数无效，请检查范围和单位",
  OVERLOAD: "队列已满，请稍后重试",
  STORAGE_FULL: "空间不足，请更换存储位置",
  WRITE_STALL: "写入停滞，请检查剩余空间和磁盘",
  MODEL_TIMEOUT: "模型超时，请改用本地规则",
  APPROVAL_REQUIRED: "需要本机确认，请在设备上核对请求",
  INCOMPLETE_SESSION: "工程不完整，请检查已提交片段",
  TIMEOUT: "原生引擎未在时限内响应，请重新连接并核对状态",
  INTERNAL: "引擎内部处理失败，请检查会话和设备状态",
};

// HTTP 列记录引擎拒绝码；传输层还可能因鉴权、格式或长度返回其他状态。
export const errorDetails = {
  PERMISSION_DENIED: [403, 3, "当前客户端无法访问目标会话或采集通道", "从本机同源页面重新授权，确认目标会话与音源"],
  DEVICE_BUSY: [409, 5, "目标端点被占用，关联输入或输出无法打开", "释放占用该端点的应用，重新枚举并选择设备"],
  DEVICE_LOST: [409, 5, "失联设备上的采集或播放路径中断", "重新连接设备并核对端点，确认后恢复受影响路径"],
  UNSUPPORTED: [422, 5, "当前后端无法启用所选格式或处理节点", "查询设备格式和 capabilities，选择受支持的参数或端点"],
  ROUTE_CYCLE: [422, 2, "闭环涉及的发送与返回路径不能提交", "移除回送到自身上游的连接，重新验证路由图"],
  REVISION_CONFLICT: [
    409,
    4,
    "目标会话已有在途或更新的版本，本批编辑未提交",
    "等待在途回执，拉取快照并核对差异后重新提交",
  ],
  INVALID_PARAM: [
    400,
    2,
    "请求格式错误或通道编辑非法，整批请求被拒绝",
    "核对协议版本、通道、范围和步长，修改内容后使用新请求 ID",
  ],
  OVERLOAD: [429, 1, "当前授权、订阅或控制队列无法接收新请求", "减少并发与重复订阅，等待在途请求结束后核对快照"],
  STORAGE_FULL: [507, 1, "目标卷无法继续保存录音分轨", "保留已提交片段，释放空间或选择其他可写位置后另开录音"],
  WRITE_STALL: [503, 1, "写盘延迟可能造成录音轨缺帧", "停止受损轨，检查磁盘写入速度并核对中断区间"],
  MODEL_TIMEOUT: [504, 6, "在线助手未及时返回目标通道的调音建议", "丢弃迟到建议，改用本地规则重新预览"],
  APPROVAL_REQUIRED: [403, 3, "目标通道的受限操作尚未获准执行", "在本机核对操作范围和目标，明确批准或取消"],
  INCOMPLETE_SESSION: [
    409,
    1,
    "会话快照或工程片段不完整，无法确认通道状态",
    "重新获取完整快照，录音工程仅从已校验的片段恢复副本",
  ],
  TIMEOUT: [504, 6, "原生控制连接可能中断，在途写入结果未知", "重新连接并读取会话快照，核对生效版本，禁止盲目重发写入"],
  INTERNAL: [500, 1, "引擎处理异常，相关通道的执行结果无法确认", "检查本机引擎状态和端点，必要时重启引擎并重新授权"],
} satisfies Record<keyof typeof errors, [httpStatus: number, exitCode: number, affects: string, recovery: string]>;
export interface Command {
  version: 1;
  requestId: string;
  sessionId: string;
  epoch: number;
  baseRevision: number;
  operation: "applyTransaction";
  args: { edits: { channelId: string; param: string; value: number }[] };
}
export type ApoReasonCode = "APO_NOT_LOADED" | "APO_IDLE" | "APO_FAULT";
/** 跨进程 APO 组件真实回写的可观测状态；只来自组件实际回写，不代表宿主期望值。 */
export interface ApoObservation {
  attached: boolean;
  reasonCode: ApoReasonCode | null;
  componentPid: number;
  generation: string;
  lockGeneration: number;
  actualVersion: number;
  desiredVersion: number;
  actualMode: 0 | 1 | 2;
  desiredMode: 0 | 1 | 2;
  desiredGainDb: number;
  actualGainDb: number;
  actualFrame: string;
  actualProcessed: string;
  leaseActive: boolean;
  emergencyLatched: boolean;
  fault: boolean;
  sampleRate: number;
  channels: number;
}
export interface Receipt {
  status: "applied";
  requestId: string;
  epoch: number;
  revision: number;
  appliedFrame: string;
  effectiveValues: Patch;
  apo?: ApoObservation;
}
export interface Graph {
  nodes: { id: string; channels: number; latencyFrames: number; bytes: number; endpoint?: string }[];
  edges: [string, string][];
  budgetBytes: number;
}
export function validateGraph(g: Graph) {
  if (
    !g.nodes.length ||
    g.nodes.length > 128 ||
    g.edges.length > 512 ||
    !Number.isSafeInteger(g.budgetBytes) ||
    g.budgetBytes < 0
  )
    throw Error("INVALID_PARAM");
  const nodes = new Map(g.nodes.map((n) => [n.id, n])),
    endpoints = new Set(),
    depth = new Map<string, number>(),
    active = new Set<string>();
  let bytes = 0;
  for (const node of g.nodes) {
    if (
      !node.id ||
      nodes.size !== g.nodes.length ||
      ![1, 2].includes(node.channels) ||
      ![node.bytes, node.latencyFrames].every((x) => Number.isSafeInteger(x) && x >= 0)
    )
      throw Error("INVALID_PARAM");
    if (node.endpoint && endpoints.has(node.endpoint)) throw Error("DEVICE_BUSY");
    if (node.endpoint) endpoints.add(node.endpoint);
    bytes += node.bytes;
  }
  if (bytes > g.budgetBytes) throw Error("OVERLOAD");
  const unique = new Set<string>();
  for (const [a, b] of g.edges) {
    const edge = JSON.stringify([a, b]);
    if (!nodes.has(a) || !nodes.has(b) || unique.has(edge)) throw Error("INVALID_PARAM");
    unique.add(edge);
  }
  function visit(id: string): number {
    if (active.has(id)) throw Error("ROUTE_CYCLE");
    if (depth.has(id)) return depth.get(id)!;
    active.add(id);
    const d =
      Math.max(0, ...g.edges.filter(([, to]) => to === id).map(([from]) => visit(from))) + nodes.get(id)!.latencyFrames;
    if (!Number.isSafeInteger(d)) throw Error("INVALID_PARAM");
    active.delete(id);
    depth.set(id, d);
    return d;
  }
  for (const key of nodes.keys()) visit(key);
  return {
    bytes,
    depth,
    compensation: g.edges.map(([from, to]) => depth.get(to)! - nodes.get(to)!.latencyFrames - depth.get(from)!),
  };
}
export type State = "idle" | "preparing" | "ready" | "running" | "stopping" | "degraded" | "faulted";
export type Recording = "off" | "arming" | "active" | "paused" | "finalizing" | "recoverable";
export interface Capability {
  supported: boolean;
  reasonCode: keyof typeof errors | null;
  range: readonly number[];
  backend: string;
  authorization: "unknown" | "granted" | "denied" | "not-required";
}
export interface Device {
  id: string;
  label: string;
  kind: "audioinput" | "audiooutput";
}
export interface Snapshot {
  epoch: number;
  revision: number;
  sessionId: string;
  params: Patch;
  state: State;
  recording: Recording;
  emergency: boolean;
}
export interface AudioEngine {
  capabilities(): Record<string, Capability>;
  listDevices(): Promise<Device[]>;
  open(): Promise<void>;
  getSnapshot(): Snapshot;
  validateGraph: typeof validateGraph;
  applyTransaction(command: Command): Promise<Receipt>;
  subscribe(listener: (event: Snapshot) => void): () => void;
  startRecording(): Promise<void>;
  stopRecording(): Promise<void>;
  close(): Promise<void>;
}
const exact = (obj: object, keys: string[]) =>
  typeof obj === "object" &&
  !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length &&
  keys.every((key) => Object.hasOwn(obj, key));
const counter = (value: number) => Number.isSafeInteger(value) && value >= 0;
// JSON Schema 和 Rust 按 Unicode 码点计数，排除孤立代理项。
const validId = (id: string, max: number) =>
  typeof id === "string" &&
  id.length > 0 &&
  id.length <= max * 2 &&
  [...id].length <= max &&
  !/[\ud800-\udfff]/u.test(id);
export const maxFrame = "18446744073709551615";
type Send = (v: Patch, edits: Patch) => Promise<string>;
export class Transactions {
  revision = 0;
  values = defaults();
  private cache = new Map<string, { body: string; receipt: Receipt }>();
  private pending: { requestId: string; body: string; result: Promise<Receipt> } | undefined;
  private frame = 0n;
  constructor(
    readonly sessionId: string,
    readonly epoch: number,
    readonly rate: number,
    readonly channel = "main",
  ) {
    if (!validId(sessionId, 128) || !validId(channel, 80) || !counter(epoch) || ![44100, 48000, 96000].includes(rate))
      throw Error("INVALID_PARAM");
  }
  command(patch: Patch, requestId: string): Command {
    return {
      version: 1,
      sessionId: this.sessionId,
      epoch: this.epoch,
      baseRevision: this.revision,
      requestId,
      operation: "applyTransaction",
      args: { edits: Object.entries(patch).map(([param, value]) => ({ channelId: this.channel, param, value })) },
    };
  }
  async submit(c: Command, send: Send): Promise<Receipt> {
    if (
      !c ||
      !exact(c, ["args", "baseRevision", "epoch", "operation", "requestId", "sessionId", "version"]) ||
      c.version !== 1 ||
      c.operation !== "applyTransaction" ||
      typeof c.requestId !== "string" ||
      !/^[\w-]{1,80}$/.test(c.requestId) ||
      !validId(c.sessionId, 128) ||
      !counter(c.epoch) ||
      !counter(c.baseRevision) ||
      !counter(this.revision) ||
      !c.args ||
      !exact(c.args, ["edits"]) ||
      !Array.isArray(c.args.edits) ||
      c.args.edits.length > 256
    )
      throw Error("INVALID_PARAM");
    const patch: Patch = Object.create(null);
    for (const e of c.args.edits) {
      if (
        !e ||
        !exact(e, ["channelId", "param", "value"]) ||
        e.channelId !== this.channel ||
        typeof e.param !== "string" ||
        Object.hasOwn(patch, e.param)
      )
        throw Error("INVALID_PARAM");
      patch[e.param] = e.value === 0 ? 0 : e.value;
    }
    const effectiveValues = Object.freeze(checked(patch, this.rate));
    // 固定字段位置，保留编辑顺序。版本、操作、通道已经校验为常量。
    const body = JSON.stringify([c.sessionId, c.epoch, c.baseRevision, c.args.edits.map((e) => [e.param, e.value])]),
      requestId = c.requestId;
    const existing = this.cache.get(requestId);
    if (existing) {
      if (existing.body !== body) throw Error("INVALID_PARAM");
      return existing.receipt;
    }
    if (this.pending?.requestId === requestId) {
      if (this.pending.body !== body) throw Error("INVALID_PARAM");
      return this.pending.result;
    }
    if (
      this.pending ||
      c.sessionId !== this.sessionId ||
      c.epoch !== this.epoch ||
      c.baseRevision !== this.revision ||
      this.revision === Number.MAX_SAFE_INTEGER
    )
      throw Error("REVISION_CONFLICT");
    const next = { ...this.values, ...effectiveValues };
    // 先登记再调用发送方，重入和并发重试都等待同一块边界。
    let start!: (response: Promise<string>) => void;
    const frame = new Promise<string>((resolve) => {
      start = resolve;
    });
    const dispatch = async () => send({ ...next }, effectiveValues);
    const result = frame.then((appliedFrame): Receipt => {
      if (
        typeof appliedFrame !== "string" ||
        !/^(0|[1-9]\d{0,19})$/.test(appliedFrame) ||
        BigInt(appliedFrame) > BigInt(maxFrame)
      )
        throw Error("INVALID_PARAM");
      if (BigInt(appliedFrame) < this.frame) throw Error("REVISION_CONFLICT");
      this.frame = BigInt(appliedFrame);
      this.values = next;
      const receipt: Receipt = Object.freeze({
        status: "applied",
        requestId,
        epoch: this.epoch,
        revision: ++this.revision,
        appliedFrame,
        effectiveValues,
      });
      this.cache.set(requestId, { body, receipt });
      if (this.cache.size > 1024) this.cache.delete(this.cache.keys().next().value!);
      return receipt;
    });
    this.pending = { requestId, body, result };
    try {
      start(dispatch());
      return await result;
    } finally {
      this.pending = undefined;
    }
  }
}
