import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import api from "../../../contracts/live/openapi.v1.json";
import event from "../../../contracts/live/event.schema.json";
import command from "../../../contracts/live/command.schema.json";
import applied from "../../../contracts/live/applied.schema.json";
import prepare from "../../../contracts/live/prepare.schema.json";

const ajv = new Ajv({ validateSchema: false });
const base = new URL("openapi.v1.json", event.$id).href;
ajv.addSchema([command, applied, prepare, event]);
ajv.addSchema({ $id: base, components: api.components });
const check = (schema: { $ref: string }, value: unknown) => ajv.validate(base + schema.$ref, value);
const post = api.paths["/api/live/v1/commands"].post;
const request = post.requestBody.content["application/json"].schema;
const success = post.responses[200].content["application/json"].schema;
const accepted = post.responses[202].content["application/json"].schema;
const snapshot = api.paths["/api/live/v1/sessions/{id}"].get.responses[200].content["application/json"].schema;
const stream = api.paths["/api/live/v1/events"].get["x-websocket"].event;
const position = { sequence: 1, epoch: 1, revision: 0, frame: "128" };
const old = {
  ...position,
  sessionId: "s1",
  channelId: "main",
  state: "running",
  recording: "off",
  params: { "input.gainDb": 0 },
  emergency: false,
  rate: 48000,
  periodFrames: 128,
  bufferFrames: 512,
  outputId: "a".repeat(64),
  callbacks: 1,
  mode: "silence",
  inputId: null,
};
const info = {
  id: `take-${"ab".repeat(16)}`,
  frames: "128",
  startFrame: "0",
  appliedFrame: "128",
  queueFrames: 0,
  capacityFrames: 512,
  highWaterFrames: 128,
  failure: null,
};
const payload = { recording: "active", recordingVersion: 1, recordingInfo: info };
const current = { ...old, ...payload, canRecord: true, recordFreeBytes: "18446744073709551615" };
const message = { ...position, kind: "recording", payload };
const overflow = "18446744073709551616";
const path = "../take.wav";

describe("原生录制契约", () => {
  it("仅开始与恢复要求挑战码，所有动作拒绝路径、额外字段与无效版本", () => {
    for (const operation of ["startRecording", "pauseRecording", "resumeRecording", "stopRecording"]) {
      const approval = operation === "startRecording" || operation === "resumeRecording";
      const args = { recordingVersion: 0, ...(approval && { challenge: "ABCD1234" }) };
      const item = { version: 1, requestId: "r1", epoch: 1, baseRevision: 0, sessionId: "s1", operation, args };
      expect(check(request, item)).toBe(true);
      expect(ajv.validate(command.$id, item)).toBe(false);
      for (const patch of [
        { path },
        { operation: "record" },
        { args: { ...args, path } },
        { args: { recordingVersion: 0, ...(!approval && { challenge: "ABCD1234" }) } },
        { args: { ...args, challenge: "abcd1234" } },
        ...[-1, 0.1, "0", Number.MAX_SAFE_INTEGER].map((recordingVersion) => ({ args: { ...args, recordingVersion } })),
      ])
        expect(check(request, { ...item, ...patch })).toBe(false);
    }
  });

  it("录制仅返回已生效的独立回执，不允许参数预备回执或路径", () => {
    const values = { recording: "active", frames: "128", takeId: info.id };
    const receipt = {
      status: "applied",
      requestId: "r1",
      epoch: 1,
      revision: 0,
      appliedFrame: "128",
      recordingVersion: 1,
      effectiveValues: values,
    };
    for (const recording of ["active", "paused", "off"]) {
      const item = { ...receipt, effectiveValues: { ...values, recording } };
      expect(check(success, item)).toBe(true);
      expect(check(accepted, item)).toBe(false);
      expect(ajv.validate(applied.$id, item)).toBe(false);
    }
    for (const patch of [
      { status: "accepted" },
      { path },
      { recordingVersion: 0 },
      { appliedFrame: 128 },
      ...[{ recording: "arming" }, { takeId: path }, { path }, { frames: overflow }].map((change) => ({
        effectiveValues: { ...values, ...change },
      })),
    ])
      expect(check(success, { ...receipt, ...patch })).toBe(false);
  });

  it("兼容旧关闭快照，新字段必须成组出现，事件只包含录制状态、版本和详情", () => {
    expect(check(snapshot, old)).toBe(true);
    expect(check(snapshot, current)).toBe(true);
    expect(check(snapshot, { ...current, recordFreeBytes: null })).toBe(true);
    for (const key of ["canRecord", "recordFreeBytes", "recordingVersion", "recordingInfo"]) {
      const partial: Record<string, unknown> = { ...current, recording: "off" };
      delete partial[key];
      expect(check(snapshot, partial)).toBe(false);
    }
    for (const patch of [{ canRecord: 1 }, { recordFreeBytes: overflow }, { recordFreeBytes: 0 }, { path }])
      expect(check(snapshot, { ...current, ...patch })).toBe(false);
    for (const patch of [{ canRecord: true }, { recordFreeBytes: null }, { path }])
      expect(check(stream, { ...message, payload: { ...payload, ...patch } })).toBe(false);
  });

  it("快照和事件共享录制详情的状态约束、计数器和十进制帧号校验", () => {
    function verify(change: object, valid: boolean) {
      expect(check(snapshot, { ...current, ...change })).toBe(valid);
      expect(check(stream, { ...message, payload: { ...payload, ...change } })).toBe(valid);
    }
    for (const recording of ["off", "arming", "active", "paused", "finalizing", "recoverable"]) {
      verify({ recording }, true);
      verify({ recording, recordingInfo: null }, recording === "off" || recording === "arming");
    }
    verify({ recording: "unknown" }, false);
    verify({ recordingVersion: Number.MAX_SAFE_INTEGER + 1 }, false);
    for (const change of [
      { path },
      { id: info.id.toUpperCase() },
      { frames: "01" },
      { startFrame: -1 },
      { appliedFrame: overflow },
      { queueFrames: -1 },
      { capacityFrames: 1.5 },
      { highWaterFrames: "0" },
      { failure: false },
    ])
      verify({ recordingInfo: { ...info, ...change } }, false);
  });
});
