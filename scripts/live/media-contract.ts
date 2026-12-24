import { object } from "./recording-contract";

export function mediaContract(frame: object, counter: object, requestId: object) {
  const positive = { ...counter, minimum: 1 };
  const bool = { type: "boolean" };
  const nil = { type: "null" };
  const source = { enum: ["demo", "file"] };
  const common = { version: counter, appliedFrame: frame, underruns: counter, outputSuppressed: bool };
  const empty = { $ref: "#/$defs/EmptyPlayback" };
  const loaded = { $ref: "#/$defs/LoadedPlayback" };
  const silence = { mode: { const: "silence" }, playback: empty };
  const playback = { mode: { const: "playback" }, playback: loaded };
  const envelope = {
    version: { const: 1 },
    requestId,
    sessionId: { $ref: "./command.schema.json#/properties/sessionId" },
    epoch: positive,
    baseRevision: counter,
  };
  // 成功操作必须能安全地递增一次播放版本。
  const args = { playbackVersion: { ...counter, maximum: Number.MAX_SAFE_INTEGER - 1 } };
  return {
    defs: {
      EmptyPlayback: object({
        ...common,
        source: { const: "none" },
        state: { const: "empty" },
        position: { const: "0" },
        duration: { const: "0" },
        loop: { const: false },
        error: nil,
      }),
      LoadedPlayback: {
        ...object({
          ...common,
          source,
          position: frame,
          duration: { ...frame, not: { const: "0" } },
          loop: bool,
          state: { enum: ["playing", "paused", "ended", "faulted"] },
          error: { enum: [null, "OVERLOAD", "INCOMPLETE_SESSION"] },
        }),
        if: { properties: { state: { const: "faulted" } } },
        then: { properties: { error: { type: "string" } } },
        else: { properties: { error: nil } },
      },
      Playback: { oneOf: [empty, loaded] },
    },
    silence,
    playback,
    payload: { oneOf: [object(silence), object(playback)] },
    command: {
      description: "file 仅指本机已选媒体，禁止提交系统路径。媒体命令成功仅返回 200，不返回 202。",
      oneOf: [
        object({ ...envelope, operation: { const: "loadMedia" }, args: object({ ...args, source }) }),
        object({ ...envelope, operation: { enum: ["pauseMedia", "playMedia", "unloadMedia"] }, args: object(args) }),
        object({ ...envelope, operation: { const: "seekMedia" }, args: object({ ...args, position: frame }) }),
        object({ ...envelope, operation: { const: "loopMedia" }, args: object({ ...args, loop: bool }) }),
      ],
    },
    receipt: {
      description:
        "requestId、epoch 与请求一致，revision 等于 baseRevision。playback.version 等于 args.playbackVersion + 1，playback.appliedFrame 与回执一致，position 为该操作生效边界的播放位置。",
      ...object({
        status: { const: "applied" },
        requestId,
        epoch: positive,
        revision: counter,
        appliedFrame: frame,
        effectiveValues: object({
          playback: {
            allOf: [
              { $ref: "./event.schema.json#/$defs/Playback" },
              { type: "object", properties: { version: positive } },
            ],
          },
        }),
      }),
    },
  };
}
