import Ajv from "ajv";
import { describe, expect, it } from "vitest";
import api from "../../../contracts/live/openapi.v1.json";
import dictionary from "../../../contracts/live/errors.v1.json";
import event from "../../../contracts/live/event.schema.json";
import command from "../../../contracts/live/command.schema.json";
import applied from "../../../contracts/live/applied.schema.json";
import prepare from "../../../contracts/live/prepare.schema.json";
import samples from "../../../contracts/live/samples.v1.json";
import { errors } from "../../../src/core/live/protocol";
import { PublishedSession } from "../../../scripts/live/native-bridge.mjs";

// 使用发布时的相对路径解析引用，不访问网络，也不启动原生进程。
const ajv = new Ajv({ validateSchema: false });
const base = new URL("openapi.v1.json", event.$id).href;
ajv.addSchema([command, applied, prepare, event]);
ajv.addSchema({ $id: base, components: api.components });
const check = (schema: { $ref: string }, value: unknown) => ajv.validate(base + schema.$ref, value);
const paths = api.paths;
const auth = paths["/api/live/v1/authorize"].post;
const ws = paths["/api/live/v1/events"].get;
const stream = ws["x-websocket"];
const commands = paths["/api/live/v1/commands"].post;
const token = "t".repeat(43);
const initial = {
  sessionId: "s1",
  channelId: "main",
  epoch: 2,
  revision: 0,
  rate: 48000,
  callbacks: 1,
  state: "running",
  recording: "off",
  emergency: false,
  mode: "silence",
  frame: "128",
  periodFrames: 128,
  bufferFrames: 512,
  inputId: null,
  outputId: "a".repeat(64),
  params: { "input.gainDb": 0 },
};
const mute = { status: "applied", emergency: true, epoch: 2, revision: 1, appliedFrame: "48001" };

describe("本机 Live 协议", () => {
  it("每种 Rust 错误都能定位影响、恢复动作、命令响应与退出码", () => {
    const groups: [number, number, string[]][] = [
      [400, 2, ["INVALID_PARAM"]],
      [403, 3, ["PERMISSION_DENIED", "APPROVAL_REQUIRED"]],
      [409, 4, ["REVISION_CONFLICT"]],
      [409, 5, ["DEVICE_BUSY", "DEVICE_LOST"]],
      [409, 1, ["INCOMPLETE_SESSION"]],
      [422, 2, ["ROUTE_CYCLE"]],
      [422, 5, ["UNSUPPORTED"]],
      [429, 1, ["OVERLOAD"]],
      [500, 1, ["INTERNAL"]],
      [503, 1, ["WRITE_STALL"]],
      [504, 6, ["MODEL_TIMEOUT", "TIMEOUT"]],
      [507, 1, ["STORAGE_FULL"]],
    ];
    const codes = groups.flatMap(([, , names]) => names).sort();
    expect(Object.keys(errors).sort()).toEqual(codes);
    expect(Object.keys(dictionary.errors).sort()).toEqual(codes);
    for (const field of ["affects", "recovery"] as const) {
      const details = Object.values(dictionary.errors).map((entry) => entry[field]);
      expect(new Set(details).size).toBe(codes.length);
      for (const text of details) expect(text).toMatch(/[一-龥]/);
    }
    for (const [httpStatus, exitCode, names] of groups) {
      const response = api.components.responses[String(httpStatus) as keyof typeof api.components.responses];
      expect(commands.responses).toHaveProperty(String(httpStatus), { $ref: `#/components/responses/${httpStatus}` });
      for (const code of names) {
        expect(dictionary.errors).toHaveProperty(
          code,
          expect.objectContaining({ code, httpStatus, exitCode, message: errors[code as keyof typeof errors] }),
        );
        expect(response.description.split(" / ")).toContain(code);
        const schema = response.content["application/json"].schema;
        expect(check(schema, { reasonCode: code })).toBe(true);
        expect(check(schema, { status: "rejected", reasonCode: code, revision: 0 })).toBe(true);
        expect(check(schema, { status: "rejected", reasonCode: code })).toBe(false);
        expect(check(schema, { reasonCode: "UNKNOWN" })).toBe(false);
      }
    }
  });

  it("同源授权和 WebSocket 首帧独立于 HTTP Bearer", () => {
    expect(api.security).toEqual([{ bearerAuth: [] }]);
    expect(api.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
    expect(auth.security).toEqual([]);
    expect(ws.security).toEqual([]);
    expect(ws.responses).toHaveProperty("101");
    expect(ws.responses).not.toHaveProperty("200");
    expect(stream).toMatchObject({ timeoutMs: 5000, maxPayload: 1024 });
    const request = auth.requestBody.content["application/json"].schema;
    expect(check(request, { challenge: "A1B2C3D4" })).toBe(true);
    for (const invalid of ["ABC", "abcdef12", "A1B2C3D4E", "G1234567"])
      expect(check(request, { challenge: invalid })).toBe(false);
    const response = auth.responses[200].content["application/json"].schema;
    expect(check(response, { token, sessionId: "s1", expiresIn: 300 })).toBe(true);
    expect(check(response, { token, sessionId: "s1", expiresIn: 301 })).toBe(false);
    expect(check(stream.firstFrame, { token, after: 0 })).toBe(true);
    for (const invalid of [
      { token },
      { token: "short", after: 0 },
      { token, after: 0, id: "s1" },
      ...[-1, 0.1, "0", Number.MAX_SAFE_INTEGER + 1].map((after) => ({ token, after })),
    ])
      expect(check(stream.firstFrame, invalid)).toBe(false);
  });

  it("紧急静音和断开只接受空对象，回执与参数事务分离", () => {
    const emergency = paths["/api/live/v1/emergency"].post;
    const disconnect = paths["/api/live/v1/disconnect"].post;
    for (const op of [emergency, disconnect]) {
      const schema = op.requestBody.content["application/json"].schema;
      expect(check(schema, {})).toBe(true);
      for (const value of [null, [], { token }, { emergency: false }]) expect(check(schema, value)).toBe(false);
    }
    const receipt = emergency.responses[200].content["application/json"].schema;
    expect(check(receipt, mute)).toBe(true);
    expect(check(receipt, { ...mute, emergency: false })).toBe(false);
    expect(check(receipt, { ...mute, appliedFrame: 48001 })).toBe(false);
    expect(check(disconnect.responses[200].content["application/json"].schema, { status: "disconnected" })).toBe(true);
    expect(check(commands.requestBody.content["application/json"].schema, samples.prepare.request)).toBe(true);
    for (const status of [200, 202] as const) {
      const schema = commands.responses[status].content["application/json"].schema;
      expect(check(schema, samples.prepare.response)).toBe(status === 202);
      expect(check(schema, samples.apply.response)).toBe(status === 200);
    }
  });

  it("设备可返回探测错误，能力包含三元范围", () => {
    const device = {
      id: initial.outputId,
      label: "",
      kind: "audiooutput",
      roles: ["multimedia"],
      probe: null,
      reasonCode: "INTERNAL",
    };
    const devices = paths["/api/live/v1/devices"].get.responses[200].content["application/json"].schema;
    expect(check(devices, [device])).toBe(true);
    expect(check(devices, [{ ...device, probe: {} }])).toBe(false);
    const caps = paths["/api/live/v1/capabilities"].get.responses[200].content["application/json"].schema;
    const level = {
      supported: true,
      reasonCode: null,
      range: [-60, 12, 0.1],
      backend: "wasapi",
      authorization: "not-required",
    };
    expect(check(caps, { level })).toBe(true);
    expect(check(caps, { level: { ...level, range: [] } })).toBe(false);
  });

  it("通用 Rust 事件保留可选请求标识和可扩展载荷，原生流限定事件类型", () => {
    const shared = { sequence: 1, epoch: 0, revision: 0, frame: "0", kind: "device", payload: {} };
    for (const item of [shared, { ...shared, requestId: null }, { ...shared, requestId: "r1" }]) {
      expect(ajv.validate(event.$id, item)).toBe(true);
      expect(check(stream.event, item)).toBe(false);
    }
    expect(ajv.validate(event.$id, { ...shared, requestId: "!" })).toBe(false);
  });

  it("原生桥按序号补发，过旧和未来游标返回完整快照", () => {
    const journal = new PublishedSession(initial, 2);
    function replay(after: number) {
      const events: { kind: string; sequence: number }[] = [];
      const unsubscribe = journal.subscribe(after, (item: { kind: string; sequence: number }) => events.push(item));
      unsubscribe();
      for (const item of events) expect(check(stream.event, item), JSON.stringify(ajv.errors)).toBe(true);
      return events.map(({ kind, sequence }) => [kind, sequence]);
    }
    const schema = paths["/api/live/v1/sessions/{id}"].get.responses[200].content["application/json"].schema;
    expect(check(schema, journal.snapshot())).toBe(true);
    const duplex = {
      ...journal.snapshot(),
      mode: "monitor",
      inputId: "b".repeat(64),
      inputRate: 44100,
      inputPeriodFrames: 441,
      inputChannels: 1,
      levels: null,
    };
    expect(check(schema, duplex)).toBe(true);
    expect(
      check(schema, {
        ...duplex,
        levels: [
          [0, 0, 0, 0],
          [0.02, 0, 0.1, 0],
          [0, 0, 0, 0],
        ],
      }),
    ).toBe(true);
    for (const invalid of [
      { inputId: null },
      { mode: "silence" },
      { levels: [] },
      { inputChannels: 0 },
      { inputRate: 8000 },
    ])
      expect(check(schema, { ...duplex, ...invalid })).toBe(false);
    expect(replay(0)).toEqual([["snapshot", 1]]);
    journal.applied({ ...samples.apply.response, revision: 1 });
    journal.mute(mute);
    journal.mute(mute);
    expect(replay(1)).toEqual([
      ["applied", 2],
      ["emergency", 3],
    ]);
    expect(replay(3)).toEqual([]);
    journal.lost("TIMEOUT");
    expect(replay(1)).toEqual([["snapshot", 4]]);
    expect(replay(5)).toEqual([["snapshot", 4]]);
    expect(replay(2)).toEqual([
      ["emergency", 3],
      ["error", 4],
    ]);
    expect(
      check(stream.event, { sequence: 4, epoch: 2, frame: "48001", revision: 1, kind: "error", payload: mute }),
    ).toBe(false);
  });
});
