import { mkdir, readFile, writeFile } from "node:fs/promises";
import prettier from "prettier";
import { dirname, resolve } from "node:path";
import { controls, listening, preset } from "../../src/core/live/parameters";
import { errorDetails, errors, maxFrame } from "../../src/core/live/protocol";

import { mediaContract } from "./media-contract";
import { object, recordingContract } from "./recording-contract";
import { authorizeRequest, endpoint, systemPaths, systemSnapshots } from "./system-contract";

const root = resolve(import.meta.dirname, "../../contracts/live");
const version = 1;

const parameterDictionary = {
  version,
  schemaVersion: 1,
  parameters: controls.map((control) => ({
    id: control.id,
    unit: control.unit,
    min: control.min,
    max: control.max,
    step: control.step,
    default: control.default,
    smoothing: control.smoothing,
    latencyFrames: control.latencyFrames,
    source: control.source,
    schemaVersion: control.schemaVersion,
  })),
};

const errorDictionary = {
  version,
  errors: Object.fromEntries(
    (Object.keys(errors) as (keyof typeof errors)[]).map((code) => {
      const [httpStatus, exitCode, affects, recovery] = errorDetails[code];
      return [code, { code, message: errors[code], affects, recovery, httpStatus, exitCode }];
    }),
  ),
};

const requestIdSchema = { type: "string", pattern: "^[A-Za-z0-9_-]{1,80}$" };
const counterSchema = { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const idSchema = (maxLength: number) => ({
  type: "string",
  minLength: 1,
  maxLength,
  pattern: "^([^\\ud800-\\udfff]|[\\ud800-\\udbff][\\udc00-\\udfff])+$",
});
const paramSchema = { type: "string", enum: controls.map((c) => c.id) };
const valuesSchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 256,
  propertyNames: paramSchema,
  additionalProperties: { type: "number" },
};
// 20 位帧号按首个小于 u64 上界的数字分支匹配，无需转换为浮点数。
const frames = ["0", "[1-9][0-9]{0,18}", maxFrame];
for (const [i, digit] of [...maxFrame].entries()) {
  const min = i === 0 ? 1 : 0;
  if (Number(digit) > min)
    frames.push(`${maxFrame.slice(0, i)}[${min}-${Number(digit) - 1}][0-9]{${maxFrame.length - i - 1}}`);
}
const frameSchema = { type: "string", pattern: `^(${frames.join("|")})$` };

const commandSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://audiolens.local/contracts/live/v1/command.schema.json",
  title: "LiveCommand",
  type: "object",
  additionalProperties: false,
  required: ["version", "requestId", "sessionId", "epoch", "baseRevision", "operation", "args"],
  properties: {
    version: { const: 1 },
    requestId: requestIdSchema,
    sessionId: idSchema(128),
    epoch: counterSchema,
    baseRevision: counterSchema,
    operation: { const: "applyTransaction" },
    args: {
      type: "object",
      additionalProperties: false,
      required: ["edits"],
      properties: {
        edits: {
          type: "array",
          minItems: 1,
          maxItems: 256,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["channelId", "param", "value"],
            properties: {
              channelId: idSchema(80),
              param: paramSchema,
              value: { type: "number" },
            },
          },
        },
      },
    },
  },
};

const prepareSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://audiolens.local/contracts/live/v1/prepare.schema.json",
  title: "PrepareReceipt",
  type: "object",
  additionalProperties: false,
  required: ["status", "requestId", "epoch", "baseRevision", "effectiveValues"],
  properties: {
    status: { const: "accepted" },
    requestId: requestIdSchema,
    epoch: counterSchema,
    baseRevision: counterSchema,
    effectiveValues: valuesSchema,
  },
};

const appliedSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://audiolens.local/contracts/live/v1/applied.schema.json",
  title: "AppliedReceipt",
  type: "object",
  additionalProperties: false,
  required: ["status", "requestId", "epoch", "revision", "appliedFrame", "effectiveValues"],
  properties: {
    status: { const: "applied" },
    requestId: requestIdSchema,
    epoch: counterSchema,
    revision: counterSchema,
    appliedFrame: frameSchema,
    effectiveValues: valuesSchema,
  },
};

const recording = recordingContract(frameSchema, counterSchema, requestIdSchema);
const media = mediaContract(frameSchema, counterSchema, requestIdSchema);
const bool = { type: "boolean" };
const positive = { ...counterSchema, minimum: 1 };
const nil = { type: "null" };
const token = { type: "string", pattern: "^[A-Za-z0-9_-]{43}$" };
const reasonCode = { type: "string", enum: Object.keys(errors) };
const position = { sequence: positive, epoch: positive, frame: frameSchema, revision: counterSchema };
const snapshotFields = {
  ...position,
  sessionId: idSchema(128),
  channelId: { const: "main" },
  state: { enum: ["running", "degraded", "idle"] },
  params: { $ref: "#/$defs/Values" },
  emergency: bool,
  rate: { enum: [44100, 48000, 96000] },
  periodFrames: positive,
  bufferFrames: positive,
  outputId: endpoint,
  callbacks: positive,
};
const strip = { type: "array", minItems: 4, maxItems: 4, items: { type: "number", minimum: 0 } };
const levels = { oneOf: [nil, { type: "array", minItems: 3, maxItems: 3, items: strip }] };
const silence = recording.snapshot({ ...snapshotFields, mode: media.silence.mode, inputId: nil });
const snapshot = {
  oneOf: [
    // 保留旧静音快照的必填字段，只有静音模式允许省略播放对象。
    { ...silence, properties: { ...silence.properties, playback: media.silence.playback } },
    ...systemSnapshots(recording.snapshot, snapshotFields, levels),
    recording.snapshot({ ...snapshotFields, ...media.playback, inputId: nil, levels }),
  ],
};
const emergency = object({
  status: { const: "applied" },
  emergency: { const: true },
  appliedFrame: frameSchema,
  epoch: positive,
  revision: counterSchema,
});
const payloads = {
  recording: recording.payload,
  playback: media.payload,
  snapshot: { $ref: "#/$defs/Snapshot" },
  applied: object({ ...appliedSchema.properties, effectiveValues: { $ref: "#/$defs/Values" } }),
  emergency: { $ref: "#/$defs/EmergencyReceipt" },
  error: object({ reasonCode: { $ref: "#/$defs/ReasonCode" } }),
  state: object({ state: { const: "idle" } }),
};
// Rust 通用事件允许扩展 kind 和可选 requestId，只有原生桥限定载荷。
const nativeEvent = {
  ...object({ ...position, kind: { enum: Object.keys(payloads) }, payload: {} }),
  oneOf: Object.entries(payloads).map(([kind, payload]) => ({ properties: { kind: { const: kind }, payload } })),
};
const eventSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://audiolens.local/contracts/live/v1/event.schema.json",
  title: "LiveEvent",
  $defs: {
    Values: valuesSchema,
    ReasonCode: reasonCode,
    RecordingInfo: recording.recordingInfo,
    ...media.defs,
    Snapshot: snapshot,
    EmergencyReceipt: emergency,
    NativeEvent: nativeEvent,
  },
  type: "object",
  additionalProperties: false,
  required: ["sequence", "epoch", "frame", "kind", "revision", "payload"],
  properties: {
    sequence: { type: "integer", minimum: 1 },
    epoch: counterSchema,
    frame: frameSchema,
    kind: { type: "string" },
    requestId: { anyOf: [requestIdSchema, nil] },
    revision: counterSchema,
    payload: {},
  },
};

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const nullable = (name: string) => ({ anyOf: [ref(name), nil] });
const schemas = {
  Command: { $ref: "./command.schema.json" },
  PrepareReceipt: { $ref: "./prepare.schema.json" },
  AppliedReceipt: { $ref: "./applied.schema.json" },
  Event: { $ref: "./event.schema.json" },
  NativeEvent: { $ref: "./event.schema.json#/$defs/NativeEvent" },
  Snapshot: { $ref: "./event.schema.json#/$defs/Snapshot" },
  EmergencyReceipt: { $ref: "./event.schema.json#/$defs/EmergencyReceipt" },
  RecordingCommand: recording.command,
  RecordingReceipt: recording.receipt,
  MediaCommand: media.command,
  MediaReceipt: media.receipt,
  NativeCommand: { oneOf: [ref("Command"), ref("RecordingCommand"), ref("MediaCommand")] },
  NativeAppliedReceipt: { oneOf: [ref("AppliedReceipt"), ref("RecordingReceipt"), ref("MediaReceipt")] },
  AuthorizeRequest: authorizeRequest,
  StopRequest: object({ sessionId: snapshotFields.sessionId, epoch: positive }),
  Stopped: payloads.state,
  Authorization: object({ token, expiresIn: { const: 300 }, sessionId: idSchema(128) }),
  Empty: object({}),
  Disconnected: object({ status: { const: "disconnected" } }),
  FirstFrame: object({ token, after: counterSchema }),
  ReasonCode: { $ref: "./event.schema.json#/$defs/ReasonCode" },
  Error: object({ reasonCode: ref("ReasonCode") }),
  Rejected: object({ status: { const: "rejected" }, reasonCode: ref("ReasonCode"), revision: counterSchema }),
  Failure: { oneOf: [ref("Error"), ref("Rejected")] },
  Capabilities: {
    type: "object",
    minProperties: 1,
    propertyNames: { $ref: "./event.schema.json#/$defs/Values/propertyNames" },
    additionalProperties: object({
      supported: bool,
      reasonCode: { enum: [null, "UNSUPPORTED"] },
      backend: { const: "wasapi" },
      authorization: { const: "not-required" },
      range: {
        type: "array",
        minItems: 3,
        maxItems: 3,
        items: { type: "number" },
        description: "下限、实际采样率下的上限、步长",
      },
    }),
  },
  Devices: {
    type: "array",
    items: object({
      id: endpoint,
      label: { type: "string" },
      kind: { enum: ["audioinput", "audiooutput"] },
      roles: { type: "array", uniqueItems: true, items: { enum: ["multimedia", "console", "communications"] } },
      probe: nullable("Probe"),
      reasonCode: nullable("ReasonCode"),
    }),
  },
  Probe: object({
    mix: ref("Format"),
    supported: bool,
    currentError: nullable("ReasonCode"),
    current: { anyOf: [object({ format: ref("Format"), frames: positive }), nil] },
    periods: object({ default: positive, fundamental: positive, minimum: positive, maximum: positive }),
  }),
  Format: object({
    rate: counterSchema,
    channels: counterSchema,
    bits: counterSchema,
    blockAlign: counterSchema,
    float32: bool,
    channelMask: { anyOf: [counterSchema, nil] },
  }),
};
const content = (name: keyof typeof schemas) => ({ "application/json": { schema: ref(name) } });
const body = (name: keyof typeof schemas) => ({ required: true, content: content(name) });
const response = (description: string, name: keyof typeof schemas) => ({ description, content: content(name) });
// 同一状态可由 HTTP 校验或原生拒绝产生，保留两种响应形状。
const reasons: Record<number, string[]> = {
  401: ["PERMISSION_DENIED"],
  404: ["INVALID_PARAM"],
  413: ["INVALID_PARAM"],
  415: ["INVALID_PARAM"],
  500: ["INCOMPLETE_SESSION"],
};
for (const { code, httpStatus } of Object.values(errorDictionary.errors)) (reasons[httpStatus] ??= []).push(code);
const failures = (...statuses: number[]) =>
  Object.fromEntries(statuses.map((status) => [status, { $ref: `#/components/responses/${status}` }]));
const readErrors = failures(400, 401, 403, 404, 500);
const engineErrors = failures(409, 422, 429, 504);
const writeErrors = failures(413, 415);
const openApi = {
  openapi: "3.1.0",
  info: {
    title: "AudioLens Live API",
    version: "1.0.0",
    description: [
      "仅限本机回环 HTTP。Host 必须为 127.0.0.1:实际端口，Origin 精确匹配同源地址。禁止查询串和片段。",
      "HTTP 的 Sec-Fetch-Site 若存在必须是 same-origin，只有带此值的 GET 可省略 Origin。GET 不带请求体。",
      "Host、Origin、Authorization、Sec-Fetch-Site、Content-Type 不可重复。POST 仅接受 UTF-8 application/json 对象，最大 65536 字节，无 Content-Encoding、顶层 token 或非有限数。",
      "令牌只驻留内存，禁止写入 URL、日志、工程及持久配置。每次访问均核对当前快照的 sessionId，响应禁止缓存。",
    ].join(""),
  },
  servers: [{ url: "/", description: "使用启动时分配的 127.0.0.1 同源端口" }],
  security: [{ bearerAuth: [] }],
  paths: {
    ...systemPaths(body, response, failures),
    "/api/live/v1/authorize": {
      post: {
        security: [],
        requestBody: body("AuthorizeRequest"),
        description:
          "本机确认一次性挑战码。300 秒内禁止重用。审批并发、60 秒内累计 5 次失败或容量耗尽返回 429。仅 GUI 模式可附带 route，monitor 和 loopback 均须本机原生弹窗确认。",
        responses: {
          200: response("有效期 300 秒，绑定当前会话", "Authorization"),
          ...failures(400, 403, 409, 429, 500),
          ...writeErrors,
        },
      },
    },
    "/api/live/v1/capabilities": {
      get: { responses: { 200: response("按参数 ID 返回能力", "Capabilities"), ...readErrors } },
    },
    "/api/live/v1/devices": {
      get: { responses: { 200: response("设备及格式探测结果", "Devices"), ...readErrors, ...engineErrors } },
    },
    "/api/live/v1/sessions/{id}": {
      get: {
        parameters: [{ name: "id", in: "path", required: true, schema: idSchema(128) }],
        description: "id 必须为授权会话 ID 的 encodeURIComponent 编码。",
        responses: { 200: response("已发布的完整会话快照", "Snapshot"), ...readErrors },
      },
    },
    "/api/live/v1/commands": {
      post: {
        description:
          "本会话 main 通道的原子参数事务可用相同 requestId 与内容幂等重试，改内容须换 ID。录制动作禁止自动重试，仅开始和恢复须提交本机挑战码，禁止指定路径。冲突先获取快照。桥接 RPC 含封装和换行最多 65536 字节。",
        requestBody: body("NativeCommand"),
        responses: {
          202: response("仅参数事务可返回 accepted，等待音频块边界的 applied 事件", "PrepareReceipt"),
          200: response("参数事务、录制或媒体动作已生效的 applied 回执", "NativeAppliedReceipt"),
          ...failures(...Object.keys(reasons).map(Number)),
        },
      },
    },
    "/api/live/v1/emergency": {
      post: {
        requestBody: body("Empty"),
        responses: {
          200: response("锁定紧急静音，不解除静音、不递增参数版本", "EmergencyReceipt"),
          ...readErrors,
          ...writeErrors,
          ...engineErrors,
        },
      },
    },
    "/api/live/v1/disconnect": {
      post: {
        requestBody: body("Empty"),
        responses: {
          200: response("撤销本令牌并断开关联订阅，保留引擎和其他会话令牌", "Disconnected"),
          ...readErrors,
          ...writeErrors,
        },
      },
    },
    "/api/live/v1/events": {
      get: {
        security: [],
        description:
          "WebSocket 必须精确匹配 Origin，Sec-Fetch-Site 可缺省或为 same-origin、same-site。禁止 Authorization 和 Sec-WebSocket-Protocol。最多 32 个连接。",
        responses: { 101: { description: "Switching Protocols，升级后须在 5 秒内完成首帧授权" }, ...failures(403) },
        "x-websocket": {
          firstFrame: ref("FirstFrame"),
          event: ref("NativeEvent"),
          timeoutMs: 5000,
          maxPayload: 1024,
          authorization:
            "仅发送一个 JSON 文本帧 {token, after}。二进制、额外消息、授权失败、令牌到期、撤销或会话变化均断开。",
          reconnect:
            "首次 after=0。重连提交最后收到的 sequence，过期须重新授权。仅补发 sequence > after 的事件，追平后等待。默认缓存 256 条，after < oldest - 1 或超过当前序号时返回 snapshot。不得重发录制、路由或权限动作。",
          backpressure: "待发队列最多 2048 条，含套接字积压最多 262144 字节，超限断开后按序号重连。",
        },
      },
    },
  },
  components: {
    securitySchemes: {
      bearerAuth: {
        type: "http",
        scheme: "bearer",
        description: "Authorization 使用 Bearer 加空格及 43 位 base64url 令牌",
      },
    },
    responses: Object.fromEntries(
      Object.entries(reasons).map(([status, codes]) => {
        const transportOnly = [401, 404, 413, 415].includes(Number(status));
        return [status, response(codes.join(" / "), transportOnly ? "Error" : "Failure")];
      }),
    ),
    schemas,
  },
};

const request = {
  version: 1,
  requestId: "test-0001",
  sessionId: "s1",
  epoch: 2,
  baseRevision: 17,
  operation: "applyTransaction",
  args: { edits: [{ channelId: "mic1", param: "input.gainDb", value: -3 }] },
};
const samples = {
  version,
  prepare: {
    request,
    response: {
      status: "accepted",
      requestId: "test-0001",
      epoch: 2,
      baseRevision: 17,
      effectiveValues: { "input.gainDb": -3 },
    },
  },
  apply: {
    request: { requestId: "test-0001", audioBlockFrame: "48000" },
    response: {
      status: "applied",
      requestId: "test-0001",
      epoch: 2,
      revision: 18,
      appliedFrame: "48000",
      effectiveValues: { "input.gainDb": -3 },
    },
  },
};

const files: Record<string, unknown> = {
  "parameters.v1.json": parameterDictionary,
  "presets.v1.json": {
    version,
    schemaVersion: version,
    presets: Object.fromEntries(
      Object.keys(listening).map((id) => [
        id,
        { light: preset(id, 0.5), standard: preset(id, 1), strong: preset(id, 1.5) },
      ]),
    ),
  },
  "errors.v1.json": errorDictionary,
  "command.schema.json": commandSchema,
  "prepare.schema.json": prepareSchema,
  "applied.schema.json": appliedSchema,
  "event.schema.json": eventSchema,
  "openapi.v1.json": openApi,
  "samples.v1.json": samples,
};
await mkdir(root, { recursive: true });
await Promise.all(
  Object.entries(files).map(async ([name, value]) => {
    const path = resolve(root, name);
    await mkdir(dirname(path), { recursive: true });
    // OpenAPI 与事件的短对象允许同行排版，其余文件保持原生成格式。
    const json = JSON.stringify(value, null, value === openApi || value === eventSchema ? 0 : 2);
    const formatted = await prettier.format(json, { parser: "json", printWidth: 120 });
    const existing = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (existing !== formatted) await writeFile(path, formatted, "utf8");
  }),
);
process.stdout.write(`generated ${Object.keys(files).length} live contract files\n`);
