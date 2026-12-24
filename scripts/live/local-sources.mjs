import { validEndpoint } from "./native-route.mjs";

function exact(value, keys) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.hasOwn(value, key))
  );
}

export function approvalRoute(body, enabled) {
  if (exact(body, ["challenge"])) return;
  if (!enabled || !exact(body, ["challenge", "route"])) throw Error("INVALID_PARAM");
  const { route } = body;
  const { kind, inputId, outputId, micId, micGainDb, takeover } = route ?? {};
  const endpoints = ["kind", "inputId", "outputId"];
  if (kind === "apo") {
    // 全局 APO 路由只绑定已存在的输出端点，不携带输入/麦克风/试听切换到第二设备。
    if (!exact(route, ["kind", "outputId"]) || !validEndpoint(outputId)) throw Error("INVALID_PARAM");
    return route;
  }
  if (!validEndpoint(inputId)) throw Error("INVALID_PARAM");
  if (kind === "monitor") {
    if (!exact(route, endpoints) || !validEndpoint(outputId)) throw Error("INVALID_PARAM");
  } else if (
    kind !== "loopback" ||
    (takeover !== undefined && (takeover !== true || outputId === null || micId !== null)) ||
    !exact(
      route,
      takeover === true ? [...endpoints, "micId", "micGainDb", "takeover"] : [...endpoints, "micId", "micGainDb"],
    ) ||
    (outputId !== null && !validEndpoint(outputId)) ||
    (micId !== null && !validEndpoint(micId)) ||
    !Number.isFinite(micGainDb) ||
    micGainDb < -24 ||
    micGainDb > 12 ||
    !Number.isInteger(micGainDb * 2) ||
    (micId === null && micGainDb !== 0)
  )
    throw Error("INVALID_PARAM");
  // 无输出、无麦克风时两个 null 不代表同一端点。
  const ids = [inputId, outputId, micId].filter((id) => id !== null && id !== undefined);
  if (new Set(ids).size !== ids.length) throw Error("ROUTE_CYCLE");
  return route;
}

function publicFormat(format) {
  if (format === null || format === undefined) return format;
  const { rate, channels, bits, blockAlign, float32, channelMask } = format;
  return { rate, channels, bits, blockAlign, float32, channelMask };
}

// 未授权的设备列表只保留 Devices 契约字段，排除原生探测附带的路径和凭据。
function publicDevice({ id, label, kind, roles, probe, reasonCode }) {
  const device = { id, label, kind, roles, reasonCode, probe };
  if (probe !== null && probe !== undefined) {
    const { mix, supported, currentError, current, periods } = probe;
    device.probe = {
      mix: publicFormat(mix),
      supported,
      currentError,
      current: current && { format: publicFormat(current.format), frames: current.frames },
      periods: periods && {
        default: periods.default,
        fundamental: periods.fundamental,
        minimum: periods.minimum,
        maximum: periods.maximum,
      },
    };
  }
  return device;
}

export function createSourceReader(sources) {
  let busy = false;
  let calls = [];
  return async (body) => {
    if (!exact(body, [])) throw Error("INVALID_PARAM");
    const now = Date.now();
    calls = calls.filter((time) => time > now - 60000);
    if (busy || calls.length >= 10) throw Error("OVERLOAD");
    // 读取完请求体后同步占用名额，失败也计入速率，直到探测结束才释放。
    busy = true;
    calls.push(now);
    try {
      const devices = await sources();
      if (!Array.isArray(devices)) throw Error("INCOMPLETE_SESSION");
      return devices.map(publicDevice);
    } finally {
      busy = false;
    }
  };
}

export async function stopSession(engine, body, snapshot) {
  if (
    !exact(body, ["sessionId", "epoch"]) ||
    typeof body.sessionId !== "string" ||
    !body.sessionId ||
    !Number.isSafeInteger(body.epoch) ||
    body.epoch < 1
  )
    throw Error("INVALID_PARAM");
  if (body.sessionId !== snapshot.sessionId) throw Error("PERMISSION_DENIED");
  if (body.epoch !== snapshot.epoch || ["arming", "active", "paused", "finalizing"].includes(snapshot.recording))
    throw Error("REVISION_CONFLICT");
  if (typeof engine.stop !== "function") throw Error("UNSUPPORTED");
  const result = await engine.stop(body.sessionId, body.epoch);
  if (result?.state !== "idle") throw Error("INCOMPLETE_SESSION");
}
