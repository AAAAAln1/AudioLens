// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4173/"}
import { enableAutoUnmount, flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { nativeClient } from "../../../src/app/live/nativeClient";
import {
  recordingCommand,
  validRecordingReceipt,
  validSnapshot,
  type NativeSnapshot,
} from "../../../src/app/live/nativeProtocol";
import NativeConsole from "../../../src/ui/live/NativeConsole.vue";
import { nativeText as n } from "../../../src/ui/i18n/catalog/native";

enableAutoUnmount(afterEach);
const info = {
  id: "take-" + "ab".repeat(16),
  frames: "2928000",
  startFrame: "9007199254740993",
  appliedFrame: "9007199254740994",
  queueFrames: 240,
  capacityFrames: 96000,
  highWaterFrames: 480,
  failure: null,
};
const initial: NativeSnapshot = {
  sessionId: "session",
  epoch: 3,
  revision: 4,
  sequence: 1,
  state: "running",
  channelId: "main",
  mode: "silence",
  inputId: null,
  outputId: "ab".repeat(32),
  frame: "9007199264740999",
  callbacks: 22,
  emergency: false,
  rate: 48000,
  periodFrames: 480,
  bufferFrames: 960,
  params: { bass: 0 },
  recording: "off",
  recordingVersion: 0,
  canRecord: true,
  recordFreeBytes: "1024",
  recordingInfo: null,
};
type Command = ReturnType<typeof recordingCommand>;
const response = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
function applied(command: Command) {
  const { operation, requestId, args } = command;
  const recording = operation === "stopRecording" ? "off" : operation === "pauseRecording" ? "paused" : "active";
  return {
    status: "applied",
    requestId,
    epoch: command.epoch,
    revision: command.baseRevision,
    appliedFrame: info.appliedFrame,
    recordingVersion: args.recordingVersion + 1,
    effectiveValues: { recording, takeId: info.id, frames: info.frames },
  } as const;
}
let state: NativeSnapshot;
let client: ReturnType<typeof nativeClient>;
let event: (sequence: number) => void;
class Socket {
  onmessage?: (message: { data: string }) => void;
  close = vi.fn();
  constructor() {
    event = (sequence) => {
      const { epoch, revision, frame } = state;
      this.onmessage?.({ data: JSON.stringify({ epoch, revision, frame, sequence, kind: "recording" }) });
    };
  }
}
const post = vi.fn(async (command: Command, signal: AbortSignal) => {
  expect(signal.aborted).toBe(false);
  const result = applied(command);
  state = {
    ...state,
    recording: result.effectiveValues.recording,
    recordingVersion: result.recordingVersion,
    recordingInfo: info,
    sequence: state.sequence + 1,
  };
  return response(result);
});
const network = vi.fn(async (url: string, options: RequestInit) => {
  if (url.endsWith("/authorize")) return response({ token: "local", sessionId: state.sessionId, expiresIn: 300 });
  if (url.endsWith("/sessions/session")) return response(state);
  if (url.endsWith("/devices")) return response([]);
  if (url.endsWith("/commands")) {
    expect(options.headers).toMatchObject({ Authorization: "Bearer local" });
    return post(JSON.parse(String(options.body)), options.signal!);
  }
  if (url.endsWith("/emergency")) state = { ...state, emergency: true };
  return response({});
});
beforeEach(() => {
  state = { ...initial };
  client = nativeClient();
  vi.stubGlobal("fetch", network);
  vi.stubGlobal("WebSocket", Socket);
  const meta = document.createElement("meta");
  meta.name = "audiolens-native";
  meta.content = "1";
  document.head.append(meta);
});
afterEach(() => {
  client.close();
  document.head.querySelector('meta[name="audiolens-native"]')?.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
it("rejects malformed recording counters, paths, and mismatched receipts", () => {
  const active = { ...initial, recording: "active", recordingInfo: info } as const;
  expect(validSnapshot(active, "session")).toBe(true);
  for (const patch of [
    { recordingVersion: -1 },
    { recordingVersion: Number.MAX_SAFE_INTEGER + 1 },
    { recordFreeBytes: "-1" },
    { recordingInfo: null },
    { recordingInfo: { ...info, id: "../take" } },
    { recordingInfo: { ...info, queueFrames: 96001 } },
    { recordingInfo: { ...info, frames: "18446744073709551616" } },
  ])
    expect(validSnapshot({ ...active, ...patch }, "session")).toBe(false);
  const cmd = recordingCommand(active, "pauseRecording", "a", "");
  const receipt = applied(cmd);
  expect(validRecordingReceipt(receipt, cmd, info.id)).toBe(true);
  for (const patch of [
    { status: "accepted" },
    { requestId: "b" },
    { recordingVersion: 0 },
    { epoch: 1 },
    { revision: 5 },
    { appliedFrame: -1 },
    { effectiveValues: { ...receipt.effectiveValues, recording: "active" } },
    { effectiveValues: { ...receipt.effectiveValues, takeId: "take-" + "f".repeat(32) } },
  ])
    expect(validRecordingReceipt({ ...receipt, ...patch }, cmd, info.id)).toBe(false);
});
it("displays the terminal challenge, digital silence, recorded time, queue and retained take", async () => {
  const ui = mount(NativeConsole);
  const click = (id: string) => ui.get(`[data-testid="${id}"]`).trigger("click");
  await click("mode-native");
  await click("native-authorize");
  await flushPromises();
  expect(ui.text()).toContain(n.record.source.silence);
  let release!: () => void;
  const apply = post.getMockImplementation()!;
  post.mockImplementationOnce(async (...args) => {
    await new Promise<void>((resolve) => (release = resolve));
    return apply(...args);
  });
  await click("native-startRecording");
  const code = post.mock.calls[0]![0].args.challenge;
  expect(ui.get('[data-testid="native-record-challenge"]').text()).toBe(`RECORD ${code}`);
  expect(ui.text()).not.toContain(n.record.states.active);
  release();
  await flushPromises();
  expect(ui.text()).toContain("00:01:01");
  expect(ui.text()).toContain("240 / 96000");
  for (const operation of ["pauseRecording", "resumeRecording", "stopRecording"]) {
    await click(`native-${operation}`);
    await flushPromises();
  }
  expect(ui.text()).toContain(info.id);
  expect(ui.text()).toContain(n.record.states.off);
  expect(post.mock.calls.map(([cmd]) => cmd.args)).toEqual([
    { recordingVersion: 0, challenge: expect.stringMatching(/^[A-F0-9]{8}$/) },
    { recordingVersion: 1 },
    { recordingVersion: 2, challenge: expect.stringMatching(/^[A-F0-9]{8}$/) },
    { recordingVersion: 3 },
  ]);
});
it("identifies real monitor input and incomplete recordings without claiming the mic is idle", async () => {
  state = {
    ...initial,
    mode: "monitor",
    inputId: "cd".repeat(32),
    inputRate: 44100,
    inputChannels: 2,
    inputPeriodFrames: 441,
    levels: null,
    recording: "recoverable",
    recordingInfo: { ...info, failure: "WRITE_STALL" },
  };
  const ui = mount(NativeConsole);
  await ui.get('[data-testid="mode-native"]').trigger("click");
  await ui.get('[data-testid="native-authorize"]').trigger("click");
  await flushPromises();
  expect(ui.text()).toContain(n.record.source.monitor);
  expect(ui.text()).not.toContain(n.capture);
  expect(ui.text()).toContain("WRITE_STALL");
  expect(ui.find('[data-testid="native-startRecording"]').exists()).toBe(false);
});
it("keeps stop and emergency available during approval and ignores superseded failures", async () => {
  state = { ...state, recording: "paused", recordingInfo: info };
  await client.authorize();
  let reject!: () => void;
  post.mockImplementationOnce(() => new Promise((resolve) => (reject = () => resolve(response({}, 403)))));
  const pending = client.record("resumeRecording");
  expect(client.editable.value).toBe(true);
  await client.emergency();
  await client.record("stopRecording");
  expect(client.snapshot.value).toMatchObject({ emergency: true, recording: "off" });
  reject();
  await pending;
  expect(client.recordError.value).toBe("");
  expect(post).toHaveBeenCalledTimes(2);
});
it("refreshes on recording events, ignores stale versions and never trusts an accepted response", async () => {
  await client.authorize();
  post.mockResolvedValueOnce(response({}, 202));
  await client.record("startRecording");
  expect(client.recordError.value).toBe("UNCONFIRMED");
  expect(client.snapshot.value?.recording).toBe("off");
  state = { ...initial, sequence: 2, recordingVersion: 1, recording: "active", recordingInfo: info };
  event(2);
  await flushPromises();
  expect(client.snapshot.value?.recording).toBe("active");
  state = { ...initial, sequence: 3 };
  event(3);
  await flushPromises();
  expect(client.snapshot.value?.recording).toBe("active");
  expect(post).toHaveBeenCalledTimes(1);
});
it("allows 120 seconds once, then clears approval and aborts on close", async () => {
  vi.useFakeTimers();
  await client.authorize();
  const wait = (_command: Command, signal: AbortSignal) =>
    new Promise<Response>((_, reject) => signal.addEventListener("abort", () => reject(Error())));
  post.mockImplementationOnce(wait).mockImplementationOnce(wait);
  const start = client.record("startRecording");
  await vi.advanceTimersByTimeAsync(119999);
  expect(client.recordPending.value?.challenge).toHaveLength(8);
  await vi.advanceTimersByTimeAsync(1);
  await start;
  expect(client.recordError.value).toBe("UNCONFIRMED");
  expect(post).toHaveBeenCalledTimes(1);
  const second = client.record("startRecording");
  client.close();
  await second;
  expect(client.recordPending.value).toBeUndefined();
  expect(client.recordError.value).toBe("");
  expect(client.snapshot.value).toBeUndefined();
});
