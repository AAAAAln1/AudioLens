import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import api from "../../../contracts/live/openapi.v1.json";
import event from "../../../contracts/live/event.schema.json";

const ajv = new Ajv({ validateSchema: false });
const base = new URL("openapi.v1.json", event.$id).href;
ajv.addSchema(event);
ajv.addSchema({ $id: base, components: api.components });
const check = (schema: { $ref: string }, value: unknown) => ajv.validate(base + schema.$ref, value);
const paths = api.paths;
const snapshot = paths["/api/live/v1/sessions/{id}"].get.responses[200].content["application/json"].schema;
const stream = paths["/api/live/v1/events"].get["x-websocket"].event;
const inputId = "a".repeat(64);
const outputId = "b".repeat(64);
const micId = "c".repeat(64);
const challenge = "ABCD1234";
const route = { kind: "loopback", inputId, outputId, micId, micGainDb: -0.5 };
const position = { sequence: 1, epoch: 1, revision: 0, frame: "128" };
const loopback = {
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
  callbacks: 1,
  mode: "loopback",
  inputId,
  outputId,
  inputRate: 44100,
  inputChannels: 2,
  inputPeriodFrames: 441,
  levels: null,
  outputSuppressed: false,
  micId,
  micGainDb: -0.25,
};

describe("原生回环契约", () => {
  it("HTTP 快照和原生事件共用回环字段，增益仅授权时限制步长", () => {
    const silent = { ...loopback, outputSuppressed: true, outputId: inputId, micId: null, micGainDb: -24 };
    const levels = Array.from({ length: 3 }, () => [0, 0.1, 0, 0]);
    for (const payload of [loopback, silent, { ...loopback, levels, inputChannels: 1, micGainDb: 12 }]) {
      expect(check(snapshot, payload)).toBe(true);
      expect(check(stream, { ...position, kind: "snapshot", payload })).toBe(true);
    }
    for (const key of Object.keys(loopback)) {
      const partial = Object.fromEntries(Object.entries(loopback).filter(([name]) => name !== key));
      expect(check(snapshot, partial), key).toBe(false);
    }
    for (const patch of [
      { mode: "monitor" },
      { inputId: inputId.toUpperCase() },
      { outputId: null },
      { inputRate: 8000 },
      { inputChannels: 3 },
      { inputPeriodFrames: 0 },
      { levels: [] },
      { levels: [[-1, 0, 0, 0], ...levels.slice(1)] },
      { outputSuppressed: 1 },
      { micId: "" },
      { micGainDb: -24.1 },
      { micGainDb: 12.1 },
      { micGainDb: "0" },
      { extra: true },
    ])
      expect(check(snapshot, { ...loopback, ...patch })).toBe(false);
  });

  it("关闭录音允许省略整组，活动录音必须提供详情", () => {
    const full = { ...loopback, canRecord: true, recordFreeBytes: null, recordingVersion: 1, recordingInfo: null };
    expect(check(snapshot, full)).toBe(true);
    expect(check(snapshot, { ...loopback, recordingVersion: 1 })).toBe(false);
    const active = { ...full, recording: "active" };
    expect(check(snapshot, active)).toBe(false);
    const recordingInfo = {
      id: `take-${"a".repeat(32)}`,
      frames: "128",
      startFrame: "0",
      appliedFrame: "128",
      queueFrames: 0,
      capacityFrames: 512,
      highWaterFrames: 128,
      failure: null,
    };
    expect(check(snapshot, { ...active, recordingInfo })).toBe(true);
  });

  it("授权保留挑战码，GUI 附带的两类路由均为封闭对象", () => {
    const auth = paths["/api/live/v1/authorize"].post;
    const request = auth.requestBody.content["application/json"].schema;
    const monitor = { kind: "monitor", inputId, outputId };
    expect(auth.description).toMatch(/GUI.*原生弹窗/);
    expect(check(request, { challenge })).toBe(true);
    expect(check(request, { route })).toBe(false);
    expect(check(request, { challenge, route, extra: true })).toBe(false);
    for (const value of [
      monitor,
      route,
      { ...route, outputId: null, micId: null, micGainDb: -24 },
      { ...route, micGainDb: 12 },
    ])
      expect(check(request, { challenge, route: value })).toBe(true);
    for (const value of [
      null,
      { ...monitor, inputId: null },
      { ...monitor, outputId: null },
      { ...monitor, micId },
      { ...route, kind: "unknown" },
      { ...route, inputId: null },
      { ...route, outputId: outputId.slice(1) },
      { ...route, micId: micId.toUpperCase() },
      { ...route, outputSuppressed: false },
      ...[-24.5, 0.25, 12.5, "1"].map((micGainDb) => ({ ...route, micGainDb })),
      ...Object.keys(route).map((key) => Object.fromEntries(Object.entries(route).filter(([name]) => name !== key))),
    ])
      expect(check(request, { challenge, route: value })).toBe(false);
  });

  it("GUI 同源枚举免令牌，复用设备响应", () => {
    const sources = paths["/api/live/v1/sources"].post;
    expect(sources.security).toEqual([]);
    expect(sources.description).toMatch(/GUI.*同源/);
    expect(sources.requestBody.required).toBe(true);
    const request = sources.requestBody.content["application/json"].schema;
    expect(check(request, {})).toBe(true);
    for (const value of [null, [], { token: "x" }]) expect(check(request, value)).toBe(false);
    expect(sources.responses[200].content).toEqual(paths["/api/live/v1/devices"].get.responses[200].content);
  });

  it("停止继承 Bearer 授权，严格绑定会话和正整数 epoch", () => {
    const stop = paths["/api/live/v1/stop"].post;
    expect(stop).not.toHaveProperty("security");
    expect(api.security).toEqual([{ bearerAuth: [] }]);
    expect(stop.description).toMatch(/同源.*禁止自动重发/);
    expect(stop.requestBody.required).toBe(true);
    const request = stop.requestBody.content["application/json"].schema;
    const valid = { sessionId: "s1", epoch: 1 };
    expect(check(request, valid)).toBe(true);
    for (const value of [
      { sessionId: "s1" },
      { epoch: 1 },
      { ...valid, sessionId: "" },
      { ...valid, requestId: "r" },
      ...[0, 0.5, "1", Number.MAX_SAFE_INTEGER + 1].map((epoch) => ({ ...valid, epoch })),
    ])
      expect(check(request, value)).toBe(false);
    const receipt = stop.responses[200].content["application/json"].schema;
    expect(check(receipt, { state: "idle" })).toBe(true);
    expect(check(receipt, { state: "running" })).toBe(false);
    expect(check(receipt, { state: "idle", epoch: 1 })).toBe(false);
  });
});
