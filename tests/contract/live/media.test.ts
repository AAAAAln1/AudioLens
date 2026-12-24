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
const max = Number.MAX_SAFE_INTEGER;
const limit = "18446744073709551615";
const invalidFrames = [0, -1, null, "", "00", "01", "+1", "-1", "1.0", "1e2", " 1", "18446744073709551616"];
const path = "C:\\private\\media.wav";
const header = { sequence: 4, epoch: 2, revision: 17, frame: "48000" };
const old = {
  ...header,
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
const empty = {
  version: 0,
  source: "none",
  state: "empty",
  position: "0",
  duration: "0",
  loop: false,
  appliedFrame: "0",
  underruns: 0,
  outputSuppressed: false,
  error: null,
};
const loaded = {
  ...empty,
  version: 3,
  source: "demo",
  state: "playing",
  position: "123",
  duration: limit,
  appliedFrame: header.frame,
};
const levels = Array.from({ length: 3 }, () => [0, 0.1, 0, 0]);
const active = { ...old, mode: "playback", levels, playback: loaded };
const message = { ...header, kind: "playback", payload: { mode: "playback", playback: loaded } };
const envelope = { version: 1, requestId: "m1", sessionId: "s1", epoch: 2, baseRevision: 17 };
const receipt = {
  status: "applied",
  requestId: "m1",
  epoch: 2,
  revision: 17,
  appliedFrame: header.frame,
  effectiveValues: { playback: loaded },
};

function omissions(value: object) {
  return Object.keys(value).map((key) => {
    const partial: Record<string, unknown> = { ...value };
    delete partial[key];
    return partial;
  });
}

describe("无麦播放契约", () => {
  it("静音兼容旧快照，监听禁止播放字段，播放必须带电平且无输入设备", () => {
    const monitor = {
      ...old,
      mode: "monitor",
      inputId: "b".repeat(64),
      inputRate: 48000,
      inputChannels: 2,
      inputPeriodFrames: 128,
      levels,
    };
    const recording = { recordingVersion: 0, recordingInfo: null, canRecord: false, recordFreeBytes: null };
    for (const item of [old, { ...old, playback: empty }, monitor, active, { ...active, levels: null }]) {
      expect(check(snapshot, item)).toBe(true);
      expect(check(snapshot, { ...item, ...recording })).toBe(true);
      expect(check(stream, { ...header, kind: "snapshot", payload: item })).toBe(true);
    }
    for (const item of [
      { ...monitor, playback: empty },
      { ...monitor, playback: loaded },
      { ...old, levels: null },
      { ...old, playback: loaded },
      { ...old, mode: "playback", levels },
      { ...old, mode: "playback", playback: loaded },
      { ...active, playback: empty },
      { ...active, inputId: monitor.inputId },
      { ...active, inputRate: 48000 },
      { ...active, recordingVersion: 1 },
      ...[[], levels.slice(1), [...levels, []], [[0], levels[1], levels[2]], levels.map(() => [-1, 0, 0, 0])].map(
        (bad) => ({ ...active, levels: bad }),
      ),
    ])
      expect(check(snapshot, item)).toBe(false);
  });

  it("播放事件严格绑定模式，静音仅允许完整空状态", () => {
    const silent = { mode: "silence", playback: empty };
    expect(check(stream, { ...message, payload: silent })).toBe(true);
    for (const payload of [
      ...omissions(message.payload),
      { ...message.payload, path },
      { ...message.payload, levels },
      { ...message.payload, mode: "monitor" },
      { ...message.payload, mode: "silence" },
      { ...message.payload, playback: empty },
    ])
      expect(check(stream, { ...message, payload })).toBe(false);
    for (const patch of [
      { source: "demo" },
      { state: "paused" },
      { position: "1" },
      { duration: "1" },
      { loop: true },
      { error: "OVERLOAD" },
    ]) {
      const playback = { ...empty, ...patch };
      expect(check(snapshot, { ...old, playback })).toBe(false);
      expect(check(stream, { ...message, payload: { ...silent, playback } })).toBe(false);
    }
  });

  it("快照、事件与成功回执共用完整状态、错误、计数和 u64 约束", () => {
    function verify(playback: object, valid: boolean) {
      expect(check(snapshot, { ...active, playback })).toBe(valid);
      expect(check(stream, { ...message, payload: { ...message.payload, playback } })).toBe(valid);
      expect(check(success, { ...receipt, effectiveValues: { playback } })).toBe(valid);
    }
    for (const source of ["demo", "file"]) {
      for (const state of ["playing", "paused", "ended", "faulted"]) {
        for (const error of [null, "OVERLOAD", "INCOMPLETE_SESSION"])
          verify({ ...loaded, source, state, error }, (state === "faulted") === (error !== null));
      }
    }
    verify({ ...loaded, version: max, position: limit, underruns: max, outputSuppressed: true, loop: true }, true);
    for (const partial of omissions(loaded)) verify(partial, false);
    for (const patch of [
      { path },
      { source: path },
      { source: "none" },
      { state: "empty" },
      { state: "loading" },
      { state: "faulted", error: "DEVICE_LOST" },
      { duration: "0" },
      { loop: 1 },
      { outputSuppressed: 0 },
    ])
      verify({ ...loaded, ...patch }, false);
    for (const key of ["position", "duration", "appliedFrame"])
      for (const value of invalidFrames) verify({ ...loaded, [key]: value }, false);
    for (const key of ["version", "underruns"])
      for (const value of [-1, 0.5, "1", max + 1]) verify({ ...loaded, [key]: value }, false);
  });

  it("六种操作只接受各自参数，版本必须可递增，拒绝路径与越界定位", () => {
    const operations = {
      loadMedia: { source: "demo" },
      pauseMedia: {},
      playMedia: {},
      unloadMedia: {},
      seekMedia: { position: limit },
      loopMedia: { loop: false },
    };
    for (const [operation, fields] of Object.entries(operations)) {
      const args = { playbackVersion: max - 1, ...fields };
      const item = { ...envelope, operation, args };
      expect(check(request, item)).toBe(true);
      expect(ajv.validate(command.$id, item)).toBe(false);
      for (const partial of omissions(item)) expect(check(request, partial)).toBe(false);
      for (const partial of omissions(args)) expect(check(request, { ...item, args: partial })).toBe(false);
      for (const patch of [{ version: 2 }, { operation: "media" }, { path }, { epoch: 0 }, { baseRevision: -1 }])
        expect(check(request, { ...item, ...patch })).toBe(false);
      for (const patch of [
        { path },
        { source: path },
        { source: "none" },
        { loop: 1 },
        operation === "loopMedia" ? { position: "0" } : { loop: true },
        ...[-1, 0.1, "0", max, max + 1].map((playbackVersion) => ({ playbackVersion })),
      ])
        expect(check(request, { ...item, args: { ...args, ...patch } })).toBe(false);
    }
    for (const position of invalidFrames)
      expect(check(request, { ...envelope, operation: "seekMedia", args: { playbackVersion: 0, position } })).toBe(
        false,
      );
    expect(check(request, { ...envelope, operation: "loadMedia", args: { playbackVersion: 0, source: "file" } })).toBe(
      true,
    );
  });

  it("200 返回操作边界状态，保持参数版本，202 不接收播放回执", () => {
    const seek = { ...envelope, operation: "seekMedia", args: { playbackVersion: 2, position: "123" } };
    expect(check(request, seek)).toBe(true);
    expect(check(success, receipt)).toBe(true);
    expect(receipt).toMatchObject({
      requestId: seek.requestId,
      epoch: seek.epoch,
      revision: seek.baseRevision,
      effectiveValues: {
        playback: {
          version: seek.args.playbackVersion + 1,
          position: seek.args.position,
          appliedFrame: receipt.appliedFrame,
        },
      },
    });
    const unload = { ...receipt, effectiveValues: { playback: { ...empty, version: 4, appliedFrame: header.frame } } };
    expect(check(success, unload)).toBe(true);
    for (const item of [receipt, unload]) {
      expect(ajv.validate(applied.$id, item)).toBe(false);
      expect(check(accepted, item)).toBe(false);
      expect(check(accepted, { ...prepareExample, effectiveValues: item.effectiveValues })).toBe(false);
    }
    for (const partial of omissions(receipt)) expect(check(success, partial)).toBe(false);
    for (const patch of [
      { path },
      { status: "accepted" },
      { appliedFrame: "01" },
      { revision: max + 1 },
      { effectiveValues: { playback: empty } },
      { effectiveValues: { playback: loaded, path } },
    ])
      expect(check(success, { ...receipt, ...patch })).toBe(false);
  });
});

const prepareExample = { status: "accepted", requestId: "m1", epoch: 2, baseRevision: 17 };
