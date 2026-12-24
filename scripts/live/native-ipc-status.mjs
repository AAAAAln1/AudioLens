// 回环状态只保留端点间的关系，托盘无需知道设备标识、名称或路径。
function loopbackStatus(s) {
  const present = (id) => typeof id === "string" && !!id.trim();
  const inputId = present(s.inputId) ? "input" : null;
  const outputId = present(s.outputId) ? (s.inputId === s.outputId ? inputId : "secondary") : null;
  const pick = (value, allowed) => (allowed.includes(value) ? value : undefined);
  const result = {
    mode: "loopback",
    // CLI 事务和录制需要宿主生成的会话令牌、通道及版本。
    sessionId: typeof s.sessionId === "string" && /^[a-f0-9]{32}$/.test(s.sessionId) ? s.sessionId : undefined,
    channelId: pick(s.channelId, ["main"]),
    canRecord: pick(s.canRecord, [true, false]),
    state: pick(s.state, ["idle", "preparing", "ready", "running", "stopping", "degraded", "faulted"]),
    recording: pick(s.recording, ["off", "arming", "active", "paused", "finalizing", "recoverable"]),
    emergency: pick(s.emergency, [true, false]),
    params: Object.fromEntries(Object.entries(s.params ?? {}).filter(([, value]) => Number.isFinite(value))),
    inputId,
    outputId,
    outputSuppressed: pick(s.outputSuppressed, [true, false]),
    micId: present(s.micId) ? "mic" : null,
    micGainDb: present(s.micId) && Number.isFinite(s.micGainDb) ? s.micGainDb : undefined,
  };
  for (const key of [
    "epoch",
    "sequence",
    "revision",
    "recordingVersion",
    "rate",
    "callbacks",
    "periodFrames",
    "bufferFrames",
    "inputRate",
    "inputChannels",
    "inputPeriodFrames",
  ])
    if (Number.isSafeInteger(s[key])) result[key] = s[key];
  if (Array.isArray(s.levels) && s.levels.every((row) => Array.isArray(row) && row.every(Number.isFinite)))
    result.levels = s.levels;
  return result;
}

// 只传输播放协议标量，禁止把媒体路径、标签或解码器错误文本带到 CLI。
export function statusSnapshot(snapshot) {
  if (snapshot.mode === "loopback") return loopbackStatus(snapshot);
  const { playback, ...rest } = snapshot;
  if (!playback) return rest;
  const { version, source, state, position, duration, loop, appliedFrame, underruns, outputSuppressed, error } =
    playback;
  if (
    ![version, underruns].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    ![position, duration, appliedFrame].every((v) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v)) ||
    !["none", "demo", "file"].includes(source) ||
    !["empty", "playing", "paused", "ended", "faulted"].includes(state) ||
    typeof loop !== "boolean" ||
    typeof outputSuppressed !== "boolean"
  )
    return rest;
  return {
    ...rest,
    playback: {
      version,
      source,
      state,
      position,
      duration,
      loop,
      appliedFrame,
      underruns,
      outputSuppressed,
      error: error === "OVERLOAD" || error === "INCOMPLETE_SESSION" ? error : null,
    },
  };
}

export function recordingStatus(snapshot, supported) {
  const info = snapshot.recordingInfo;
  return {
    state: snapshot.recording ?? "off",
    mode: snapshot.mode ?? "silence",
    supported,
    recordingVersion: snapshot.recordingVersion ?? null,
    recordingInfo: info
      ? {
          id: info.id,
          frames: info.frames,
          startFrame: info.startFrame,
          appliedFrame: info.appliedFrame,
          queueFrames: info.queueFrames,
          capacityFrames: info.capacityFrames,
          highWaterFrames: info.highWaterFrames,
          failure: info.failure,
        }
      : null,
    recordFreeBytes: snapshot.recordFreeBytes ?? null,
  };
}
