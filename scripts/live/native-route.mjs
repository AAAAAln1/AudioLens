// 端点名只用于本机确认，任何判断使用完整的不透明标识。角色不代表应用的实际输出。
export const validEndpoint = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const isU64 = (v) => typeof v === "string" && /^(0|[1-9]\d{0,19})$/.test(v) && BigInt(v) <= 0xffffffffffffffffn;
const isU32 = (v) => Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
const validGain = (v, min, max, step) =>
  Number.isFinite(v) && v >= min && v <= max && Math.abs(Math.round(v / step) * step - v) <= 1e-6;
const apoFields = [
  "attached",
  "reasonCode",
  "componentPid",
  "generation",
  "lockGeneration",
  "actualVersion",
  "desiredVersion",
  "actualMode",
  "desiredMode",
  "desiredGainDb",
  "actualGainDb",
  "actualFrame",
  "actualProcessed",
  "leaseActive",
  "emergencyLatched",
  "fault",
  "sampleRate",
  "channels",
];
// 全局 APO 观测快照：只接受组件真实回写产生的字段组合，拒绝伪造“已接入”。
export function validApoObservation(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return false;
  if (Object.keys(a).length !== apoFields.length || !apoFields.every((key) => Object.hasOwn(a, key))) return false;
  if (
    typeof a.attached !== "boolean" ||
    ![null, "APO_NOT_LOADED", "APO_IDLE", "APO_FAULT"].includes(a.reasonCode) ||
    !isU32(a.componentPid) ||
    !isU64(a.generation) ||
    !isU32(a.lockGeneration) ||
    !isU32(a.actualVersion) ||
    !isU32(a.desiredVersion) ||
    ![0, 1, 2].includes(a.actualMode) ||
    ![0, 1, 2].includes(a.desiredMode) ||
    !validGain(a.desiredGainDb, -12, 12, 0.1) ||
    !validGain(a.actualGainDb, -12, 12, 0.1) ||
    !isU64(a.actualFrame) ||
    !isU64(a.actualProcessed) ||
    typeof a.leaseActive !== "boolean" ||
    typeof a.emergencyLatched !== "boolean" ||
    typeof a.fault !== "boolean" ||
    ![0, 44100, 48000, 96000].includes(a.sampleRate) ||
    ![0, 1, 2].includes(a.channels) ||
    a.emergencyLatched !== (a.actualMode === 2)
  )
    return false;
  if (a.attached) {
    return (
      a.reasonCode === null &&
      !a.fault &&
      a.generation !== "0" &&
      a.lockGeneration > 0 &&
      [44100, 48000, 96000].includes(a.sampleRate) &&
      [1, 2].includes(a.channels)
    );
  }
  return a.fault ? a.reasonCode === "APO_FAULT" : a.reasonCode !== "APO_FAULT";
}
export function validateInput(snapshot) {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
  const { micId, micGainDb, outputSuppressed } = snapshot;
  const system = snapshot.mode === "loopback";
  if (
    Object.hasOwn(snapshot, "takeover") &&
    (!system || snapshot.takeover !== true || micId !== null || outputSuppressed !== false)
  )
    return false;
  if (!system && [micId, micGainDb, outputSuppressed].some((v) => v !== undefined)) return false;
  if (snapshot.mode !== "apo" && snapshot.apo !== undefined) return false;
  if (snapshot.mode === "silence") return snapshot.inputId === null && snapshot.levels === undefined;
  if (snapshot.mode === "apo") {
    const params = snapshot.params;
    return (
      snapshot.inputId === null &&
      snapshot.levels === undefined &&
      snapshot.playback === undefined &&
      validEndpoint(snapshot.outputId) &&
      snapshot.periodFrames === 0 &&
      snapshot.bufferFrames === 0 &&
      validApoObservation(snapshot.apo) &&
      (snapshot.apo.attached ? snapshot.apo.reasonCode === null : true) &&
      !!params &&
      typeof params === "object" &&
      !Array.isArray(params) &&
      Object.keys(params).length === 2 &&
      Object.hasOwn(params, "apo.eqOn") &&
      Object.hasOwn(params, "apo.eqGainDb") &&
      [0, 1].includes(params["apo.eqOn"]) &&
      validGain(params["apo.eqGainDb"], -12, 12, 0.1)
    );
  }
  const { inputId, outputId, inputRate, inputChannels, inputPeriodFrames, levels } = snapshot;
  const validLevels =
    levels === null ||
    (Array.isArray(levels) &&
      levels.length === 3 &&
      levels.every((row) => Array.isArray(row) && row.length === 4 && row.every((v) => Number.isFinite(v) && v >= 0)));
  if (snapshot.mode === "playback") {
    return (
      inputId === null &&
      validEndpoint(outputId) &&
      validLevels &&
      !!snapshot.playback &&
      [inputRate, inputChannels, inputPeriodFrames].every((v) => v === undefined)
    );
  }
  const route = system
    ? outputSuppressed === (inputId === outputId) &&
      (micId === null ? micGainDb === 0 : validEndpoint(micId) && micId !== inputId && micId !== outputId) &&
      Number.isFinite(micGainDb) &&
      Number.isInteger(micGainDb * 2) &&
      micGainDb >= -24 &&
      micGainDb <= 12 &&
      Number.isSafeInteger(snapshot.periodFrames) &&
      snapshot.periodFrames > 0 &&
      Number.isSafeInteger(snapshot.bufferFrames) &&
      snapshot.bufferFrames >= snapshot.periodFrames
    : snapshot.mode === "monitor" && inputId !== outputId;
  return (
    route &&
    validEndpoint(inputId) &&
    validEndpoint(outputId) &&
    [44100, 48000, 96000].includes(inputRate) &&
    [1, 2].includes(inputChannels) &&
    Number.isSafeInteger(inputPeriodFrames) &&
    inputPeriodFrames > 0 &&
    snapshot.playback === undefined &&
    validLevels
  );
}

const SHORT_RATE = 48000;
const shortFrames = (frames) => Number.isSafeInteger(frames) && frames > 0 && frames <= SHORT_RATE / 200;
const periodFault = (code) => Object.assign(new Error(code), { code });

function minimumPeriod(devices, id, kind) {
  const matches = devices.filter((device) => device?.id === id);
  if (!matches.length) throw periodFault("DEVICE_LOST");
  const [device] = matches;
  if (matches.length !== 1 || device.kind !== kind) throw periodFault("INVALID_PARAM");
  const { probe, reasonCode } = device;
  const error = reasonCode ?? probe?.currentError;
  if (error !== undefined && error !== null)
    throw periodFault(["DEVICE_BUSY", "DEVICE_LOST"].includes(error) ? error : "UNSUPPORTED");

  const { mix, periods, current, supported } = probe ?? {};
  // 当前共享周期可能较长；申请依据是混音格式下的最小周期，而非探测时的活动周期。
  if (
    supported !== true ||
    mix?.rate !== SHORT_RATE ||
    ![1, 2].includes(mix.channels) ||
    mix.float32 !== true ||
    mix.bits !== 32 ||
    mix.blockAlign !== mix.channels * 4 ||
    !Number.isSafeInteger(current?.frames) ||
    current.frames <= 0 ||
    !["rate", "channels", "float32", "bits", "blockAlign", "channelMask"].every(
      (key) => current.format?.[key] === mix[key],
    ) ||
    !shortFrames(periods?.minimum) ||
    !Number.isSafeInteger(periods.fundamental) ||
    periods.fundamental <= 0 ||
    periods.minimum % periods.fundamental !== 0 ||
    !Number.isSafeInteger(periods.default) ||
    !Number.isSafeInteger(periods.maximum) ||
    periods.minimum > periods.default ||
    periods.default > periods.maximum
  )
    throw periodFault("UNSUPPORTED");
  return periods.minimum;
}

export function selectPeriod(options, devices) {
  if (!options || typeof options !== "object" || Array.isArray(options)) throw periodFault("INVALID_PARAM");
  const { short = false, inputId, outputId } = options;
  if (short === false) return { short: false };
  if (short !== true || !validEndpoint(inputId) || !validEndpoint(outputId) || inputId === outputId)
    throw periodFault("INVALID_PARAM");
  if (!Array.isArray(devices)) throw periodFault("DEVICE_LOST");
  return {
    short: true,
    inputId,
    outputId,
    rate: SHORT_RATE,
    inputMinimumFrames: minimumPeriod(devices, inputId, "audioinput"),
    outputMinimumFrames: minimumPeriod(devices, outputId, "audiooutput"),
  };
}

// 仅校验打开后的实际周期，不代表物理往返延迟。缺测和过期电平均为 null，数字静音读数仍有效。
export function verifyShortPeriod(snapshot) {
  return (
    snapshot?.state === "running" &&
    snapshot.mode === "monitor" &&
    !snapshot.fallback &&
    !snapshot.reasonCode &&
    snapshot.emergency === false &&
    Number.isSafeInteger(snapshot.callbacks) &&
    snapshot.callbacks > 0 &&
    validateInput(snapshot) &&
    snapshot.levels !== null &&
    snapshot.inputRate === SHORT_RATE &&
    snapshot.rate === SHORT_RATE &&
    shortFrames(snapshot.inputPeriodFrames) &&
    shortFrames(snapshot.periodFrames) &&
    Number.isSafeInteger(snapshot.bufferFrames) &&
    snapshot.bufferFrames >= snapshot.periodFrames &&
    snapshot.bufferFrames <= SHORT_RATE
  );
}

export function routeCheck(snapshot, devices) {
  if (!Array.isArray(devices)) throw Error("INCOMPLETE_SESSION");
  function inspect(kind, id, rate) {
    if (id === null) return { state: "inactive", reasonCode: "SILENCE_MODE" };
    const matched = devices.filter((d) => d.kind === kind && d.id === id);
    if (!matched.length) return { state: "fault", reasonCode: "DEVICE_LOST" };
    if (matched.length > 1) return { state: "unknown", reasonCode: "AMBIGUOUS_ENDPOINT" };
    const [device] = matched;
    const { probe, reasonCode } = device;
    if (reasonCode || !probe?.supported || !probe.current) {
      const code = reasonCode ?? probe?.currentError ?? "FORMAT_UNKNOWN";
      return {
        state: ["DEVICE_LOST", "DEVICE_BUSY", "UNSUPPORTED"].includes(code) ? "fault" : "unknown",
        reasonCode: code,
      };
    }
    if (probe.current.format?.rate !== rate) return { state: "fault", reasonCode: "FORMAT_CHANGED" };
    return {
      state: "ok",
      reasonCode: "FORMAT_OBSERVED",
      rate,
      channels: probe.current.format.channels,
      periodFrames: probe.current.frames,
    };
  }
  const defaults = {};
  for (const role of ["console", "multimedia", "communications"]) {
    const list = devices.filter((d) => d.kind === "audiooutput" && d.roles?.includes(role));
    defaults[role] = list.length === 1 ? { matchesActive: list[0].id === snapshot.outputId } : null;
  }
  function inspectApo() {
    const matched = devices.filter((d) => d.kind === "audiooutput" && d.id === snapshot.outputId);
    if (!matched.length) return { state: "fault", reasonCode: "DEVICE_LOST" };
    if (matched.length > 1) return { state: "unknown", reasonCode: "AMBIGUOUS_ENDPOINT" };
    const [device] = matched;
    const { probe, reasonCode } = device;
    if (reasonCode || !probe?.supported || !probe.current) {
      const code = reasonCode ?? probe?.currentError ?? "FORMAT_UNKNOWN";
      return {
        state: ["DEVICE_LOST", "DEVICE_BUSY", "UNSUPPORTED"].includes(code) ? "fault" : "unknown",
        reasonCode: code,
      };
    }
    const attached = snapshot.apo?.attached === true;
    return {
      state: "ok",
      reasonCode: attached ? "APO_ACTIVE" : "APO_NOT_ATTACHED",
      rate: attached ? snapshot.apo.sampleRate : probe.current.format.rate,
      channels: attached ? snapshot.apo.channels : probe.current.format.channels,
      periodFrames: probe.current.frames,
    };
  }
  return {
    epoch: snapshot.epoch,
    revision: snapshot.revision,
    checked: true,
    mode: snapshot.mode,
    input:
      snapshot.mode === "playback"
        ? { state: "inactive", reasonCode: "FILE_SOURCE" }
        : snapshot.mode === "apo"
          ? { state: "inactive", reasonCode: "APO_GLOBAL_PATH" }
          : inspect(snapshot.mode === "loopback" ? "audiooutput" : "audioinput", snapshot.inputId, snapshot.inputRate),
    output: snapshot.mode === "apo" ? inspectApo() : inspect("audiooutput", snapshot.outputId, snapshot.rate),
    defaults,
    applicationPath: "unknown",
    physicalPlayback: "unknown",
    systemWrites: 0,
    nextAction:
      snapshot.mode === "apo"
        ? "全局 APO 实际接入与可听性需在已安装系统组件后独立核对；未接入时不会生效。"
        : "核对 Windows 音量合成器的应用输出和虚拟线方向。实际可听性须独立录回确认。",
  };
}

// 本地窗口模式要求已授权的事件连接持有采集权。最后一个连接退出后立即停流。
export function captureLease(stop, timeoutMs = 5000) {
  const clients = new Set();
  let current, timer;
  function end(id) {
    if (!current || id !== current) return;
    current = undefined;
    clearTimeout(timer);
    clients.clear();
    void stop(id);
  }
  return {
    arm(id) {
      if (id === current) return;
      clearTimeout(timer);
      clients.clear();
      current = id;
      timer = setTimeout(() => end(id), timeoutMs);
      timer.unref?.();
    },
    attach(id) {
      if (!current || current !== id) return;
      clearTimeout(timer);
      const client = Symbol();
      clients.add(client);
      return () => {
        if (clients.delete(client) && !clients.size) end(id);
      };
    },
    close() {
      clearTimeout(timer);
      clients.clear();
      current = undefined;
    },
  };
}
