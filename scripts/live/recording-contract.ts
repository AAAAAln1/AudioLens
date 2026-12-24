// 对象默认封闭，空对象也必须实际提交 {}。
export const object = (properties: Record<string, unknown>) => ({
  type: "object",
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
});

export const challenge = { type: "string", pattern: "^[A-F0-9]{8}$" };
const takeId = { type: "string", pattern: "^take-[0-9a-f]{32}$" };
const nil = { type: "null" };

export function recordingContract(frame: object, counter: object, requestId: object) {
  const positive = { ...counter, minimum: 1 };
  const recordingInfo = {
    description: "队列帧数与高水位均不得超过容量，由接收端校验。",
    ...object({
      id: takeId,
      frames: frame,
      startFrame: frame,
      appliedFrame: frame,
      queueFrames: counter,
      capacityFrames: counter,
      highWaterFrames: counter,
      failure: { anyOf: [nil, { type: "string" }] },
    }),
  };
  const state = {
    recording: { enum: ["off", "arming", "active", "paused", "finalizing", "recoverable"] },
    recordingVersion: counter,
    recordingInfo: { anyOf: [nil, { $ref: "#/$defs/RecordingInfo" }] },
  };
  const infoRule = {
    if: { properties: { recording: { enum: ["active", "paused", "finalizing", "recoverable"] } } },
    then: { properties: { recordingInfo: { type: "object" } } },
  };
  const extra = ["canRecord", "recordFreeBytes", "recordingVersion", "recordingInfo"];
  function snapshot(fields: Record<string, unknown>) {
    return {
      ...object({ ...fields, ...state, canRecord: { type: "boolean" }, recordFreeBytes: { anyOf: [nil, frame] } }),
      required: [...Object.keys(fields), "recording"],
      // 旧快照仅能在关闭状态省略整组录制字段。
      oneOf: [
        { properties: { recording: { const: "off" } }, not: { anyOf: extra.map((key) => ({ required: [key] })) } },
        { required: extra, ...infoRule },
      ],
    };
  }

  const sessionId = { $ref: "./command.schema.json#/properties/sessionId" };
  const command = { version: { const: 1 }, requestId, sessionId, epoch: positive, baseRevision: counter };
  // 成功回执会递增录制版本，命令必须留出一个安全整数。
  const args = { recordingVersion: { ...counter, maximum: Number.MAX_SAFE_INTEGER - 1 } };
  return {
    snapshot,
    recordingInfo,
    payload: { ...object(state), ...infoRule },
    command: {
      oneOf: [
        object({
          ...command,
          operation: { enum: ["startRecording", "resumeRecording"] },
          args: object({ ...args, challenge }),
        }),
        object({ ...command, operation: { enum: ["pauseRecording", "stopRecording"] }, args: object(args) }),
      ],
    },
    receipt: {
      description: "录制版本递增一，参数版本不变。开始、恢复返回 active，暂停返回 paused，停止返回 off。",
      ...object({
        status: { const: "applied" },
        requestId,
        epoch: positive,
        revision: counter,
        appliedFrame: { $ref: "./applied.schema.json#/properties/appliedFrame" },
        recordingVersion: positive,
        effectiveValues: object({
          recording: { enum: ["active", "paused", "off"] },
          takeId,
          frames: { $ref: "./event.schema.json#/properties/frame" },
        }),
      }),
    },
  };
}
