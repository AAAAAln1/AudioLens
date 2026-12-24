import { expect, it } from "vitest";
import {
  canSendMedia,
  mediaCommand,
  mediaTime,
  validMediaReceipt,
  type MediaAction,
} from "../../../src/app/live/nativeMedia";
import { validPlayback, validSnapshot, type NativeSnapshot } from "../../../src/app/live/nativeProtocol";
import type { NativePlayback } from "../../../src/core/live/diagnosticsAdapters";

const empty: NativePlayback = {
  version: 4,
  source: "none",
  state: "empty",
  position: "0",
  duration: "0",
  loop: false,
  appliedFrame: "100",
  underruns: 0,
  outputSuppressed: false,
  error: null,
};
const playing: NativePlayback = {
  ...empty,
  source: "demo",
  state: "playing",
  position: "2",
  duration: "18446744073709551615",
};
const base: NativeSnapshot = {
  sessionId: "session",
  epoch: 3,
  revision: 7,
  sequence: 10,
  frame: "120",
  rate: 48000,
  state: "running",
  recording: "off",
  emergency: false,
  channelId: "main",
  mode: "silence",
  outputId: "ae".repeat(32),
  inputId: null,
  callbacks: 10,
  periodFrames: 64,
  bufferFrames: 128,
  params: { bass: 0 },
};
const snapshot: NativeSnapshot = { ...base, mode: "playback", levels: null, playback: playing };
const valid = (s: NativeSnapshot) => validSnapshot(s, base.sessionId);
it("兼容旧静音和监听，严格区分播放源、输入及表头", () => {
  expect(valid(base)).toBe(true);
  expect(valid({ ...base, playback: empty })).toBe(true);
  expect(valid(snapshot)).toBe(true);
  const monitor: NativeSnapshot = {
    ...base,
    mode: "monitor",
    inputId: "fe".repeat(32),
    inputRate: 44100,
    inputChannels: 2,
    inputPeriodFrames: 128,
    levels: null,
  };
  expect(valid(monitor)).toBe(true);
  expect(valid({ ...monitor, playback: empty })).toBe(false);
  expect(valid({ ...base, playback: playing })).toBe(false);
  expect(valid({ ...base, playback: empty, levels: null })).toBe(false);
  expect(valid({ ...base, mode: "playback", playback: playing })).toBe(false);
  expect(valid({ ...snapshot, playback: empty })).toBe(false);
  expect(valid({ ...snapshot, inputId: monitor.inputId })).toBe(false);
  expect(valid({ ...snapshot, levels: [[], [], []] })).toBe(false);
  expect(
    valid({
      ...snapshot,
      levels: [
        [1, 2, 3, 4],
        [1, 2, 3, 4],
        [1, 2, 3, NaN],
      ],
    }),
  ).toBe(false);
});
it("逐字段校验播放快照，拒绝隐含路径、溢出和不完整状态", () => {
  for (const key of Object.keys(playing)) {
    const incomplete = Object.fromEntries(Object.entries(playing).filter(([k]) => k !== key));
    expect(validPlayback(incomplete)).toBe(false);
  }
  for (const patch of [
    { source: "mic" },
    { state: "empty" },
    { state: "running" },
    { duration: "1" },
    { position: "01" },
    { duration: "18446744073709551616" },
    { appliedFrame: 1 },
    { error: "unknown" },
    { path: "secret" },
    { loop: 1 },
    { underruns: -1 },
    { outputSuppressed: 0 },
    { version: 2 ** 53 },
    { version: 1.1 },
  ])
    expect(validPlayback({ ...playing, ...patch })).toBe(false);
  for (const error of ["INCOMPLETE_SESSION", "OVERLOAD"])
    expect(validPlayback({ ...playing, state: "faulted", error })).toBe(true);
  expect(mediaTime("44144", 44100)).toBe("00:00:01.000");
  expect(mediaTime("18446744073709551615", 48000)).toBe("106751991167:18:02.325");
});

const load = { operation: "loadMedia", source: "file" } as const;
const pause = { operation: "pauseMedia" } as const;
const play = { operation: "playMedia" } as const;
const unload = { operation: "unloadMedia" } as const;
const seek = { operation: "seekMedia", position: "18446744073709551614" } as const;
const loop = { operation: "loopMedia", loop: true } as const;
const actions = [load, pause, play, unload, seek, loop];
const allowed = (s: NativeSnapshot) => actions.filter((a) => canSendMedia(s, a));
it("按状态、录音、紧急和帧边界限制写入", () => {
  expect(allowed(base)).toEqual([]);
  expect(allowed({ ...base, playback: empty })).toEqual([load]);
  expect(allowed(snapshot)).toEqual([load, pause, unload, seek, loop]);
  expect(allowed({ ...snapshot, playback: { ...playing, state: "paused" } })).toEqual([load, play, unload, seek, loop]);
  expect(allowed({ ...snapshot, playback: { ...playing, state: "ended" } })).toEqual([load, play, unload, seek]);
  expect(allowed({ ...snapshot, playback: { ...playing, state: "faulted" } })).toEqual([load, unload, seek]);
  expect(allowed({ ...snapshot, emergency: true })).toEqual([pause, unload]);
  for (const recording of ["arming", "active", "paused", "finalizing", "recoverable"] as const) {
    expect(allowed({ ...snapshot, recording })).toEqual([pause, loop]);
    expect(allowed({ ...snapshot, recording, emergency: true })).toEqual([pause]);
  }
  for (const position of ["-1", "1.0", "01", playing.duration, "18446744073709551616"])
    expect(() => mediaCommand(snapshot, { ...seek, position }, "id")).toThrow("INVALID_PARAM");
});

it("六类命令只发白名单参数，回执绑定原图版本、播放版本和操作边界", () => {
  const paused: NativePlayback = { ...playing, state: "paused" };
  const ended: NativePlayback = { ...playing, state: "ended", position: playing.duration };
  const cases: [MediaAction, NativePlayback, NativePlayback][] = [
    [load, empty, { ...playing, source: "file", position: "0" }],
    [pause, playing, { ...paused, position: "18" }],
    [play, paused, playing],
    [play, ended, { ...playing, position: "0" }],
    [unload, playing, empty],
    [seek, playing, { ...playing, position: seek.position }],
    [seek, ended, { ...paused, position: seek.position }],
    [loop, playing, { ...playing, loop: true }],
  ];
  for (const [action, before, after] of cases) {
    const s: NativeSnapshot = before === empty ? { ...base, playback: empty } : { ...snapshot, playback: before };
    const { operation, ...args } = action;
    const extra = { ...action, path: "private" };
    const command = mediaCommand(s, extra, "id");
    expect(command).toEqual({
      version: 1,
      requestId: "id",
      sessionId: "session",
      epoch: 3,
      baseRevision: 7,
      operation,
      args: { playbackVersion: 4, ...args },
    });
    const playback = { ...after, version: 5, appliedFrame: "140" };
    const receipt = {
      status: "applied",
      requestId: "id",
      epoch: 3,
      revision: 7,
      appliedFrame: "140",
      effectiveValues: { playback },
    };
    expect(validMediaReceipt(receipt, command, s)).toBe(true);
    for (const patch of [
      { epoch: 4 },
      { revision: 8 },
      { appliedFrame: "120" },
      { requestId: "other" },
      { status: "accepted" },
    ])
      expect(validMediaReceipt({ ...receipt, ...patch }, command, s)).toBe(false);
    for (const patch of [{ version: 4 }, { version: 6 }, { state: "faulted" }, { loop: !playback.loop }])
      expect(
        validMediaReceipt({ ...receipt, effectiveValues: { playback: { ...playback, ...patch } } }, command, s),
      ).toBe(false);
  }
});
