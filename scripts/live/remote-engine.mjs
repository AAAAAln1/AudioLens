import net from "node:net";
import { randomUUID } from "node:crypto";
import { DEFAULT_PIPE } from "./native-ipc.mjs";

export function fail(code) {
  throw new Error(code);
}

const counter = (v) => Number.isSafeInteger(v) && v >= 0;
const validId = (v) => typeof v === "string" && v.length > 0 && v.length <= 80;
const operations = { mic: "input.gainDb", music: "level", monitor: "mute" };
export const permissions = ["mic", "music", "monitor", "scene", "micMeter", "musicMeter", "monitorMeter", "mainMeter"];

// 每条请求独立使用本机管道。watch 从提交前序号补发，避免错过先于响应到达的事件。
function exchange(pipe, request, applied, check) {
  return new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = net.connect(pipe);
    const timer = setTimeout(() => finish("TIMEOUT"), applied ? 4000 : 1500);
    let buffer = "";
    let watching = false;
    function finish(error, value) {
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(error));
      else resolve(value);
    }
    socket.on("error", () => finish("DEVICE_LOST"));
    socket.on("close", () => finish("DEVICE_LOST"));
    socket.once("connect", () => {
      if (check && !check()) return finish("EXPIRED");
      socket.write(JSON.stringify({ id, ...request }) + "\n");
    });
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      try {
        let end;
        while ((end = buffer.indexOf("\n")) !== -1) {
          if (end > 262144) return finish("DEVICE_LOST");
          const packet = JSON.parse(buffer.slice(0, end));
          buffer = buffer.slice(end + 1);
          if (!watching) {
            if (packet.id !== id) return finish("DEVICE_LOST");
            if (packet.ok !== true) return finish(packet.error?.code || "DEVICE_LOST");
            if (!applied) return finish(null, packet.data);
            watching = true;
          } else {
            const event = packet.event;
            if (event.kind === "applied" && event.payload?.requestId === applied) return finish(null, event.payload);
            if (["snapshot", "applied", "closed"].includes(event.kind)) return finish("REVISION_CONFLICT");
          }
        }
        if (buffer.length > 262144) finish("DEVICE_LOST");
      } catch {
        finish("DEVICE_LOST");
      }
    });
  });
}

function channelsOf(snapshot) {
  const list = snapshot.channels ?? [snapshot];
  if (!Array.isArray(list) || list.length > 64) fail("DEVICE_LOST");
  const channels = new Map();
  const ids = new Set();
  for (const item of list) {
    const id = item.channelId;
    if (!validId(id) || ids.has(id)) fail("DEVICE_LOST");
    ids.add(id);
    // 不从设备名、声源模式或列表顺序推断通道。主路只能提供自己的电平。
    const role = id === "main" ? "main" : (item.role ?? id);
    if (!["mic", "music", "monitor", "main"].includes(role)) continue;
    if (channels.has(role)) fail("UNSUPPORTED");
    channels.set(role, item);
  }
  return channels;
}

function inRange(value, [min, max, step]) {
  return (
    Number.isFinite(value) && value >= min && value <= max && Math.abs(Math.round(value / step) * step - value) < 1e-6
  );
}

function meter(data) {
  if (
    !data ||
    data.stale ||
    (data.ageMs !== undefined && (!Number.isFinite(data.ageMs) || data.ageMs < 0 || data.ageMs > 1000))
  )
    return null;
  if (data.signal === "silence" && data.levelDb === null) return { silence: true };
  if (Number.isFinite(data.levelDb) && data.levelDb >= -240 && data.levelDb <= 60) return { db: data.levelDb };
  return null;
}

// 只投影原生节目总线的有效 RMS，不把通道峰值、帧号或静音模式当作声压读数。
export function programLevel(s) {
  const output = s.levels?.[2];
  if (
    s.mode !== "monitor" ||
    s.state !== "running" ||
    !Array.isArray(output) ||
    output.length !== 4 ||
    !output.every((v) => Number.isFinite(v) && v >= 0)
  )
    return null;
  const rms = Math.max(output[0], output[1]);
  return rms === 0 ? { silence: true } : meter({ levelDb: 20 * Math.log10(rms) });
}

export function engine(dictionary, pipe = DEFAULT_PIPE) {
  const params = new Map(dictionary.parameters.map((p) => [p.id, p]));
  if (dictionary.version !== 1 || !Object.values(operations).every((id) => params.has(id))) fail("UNSUPPORTED");

  async function read() {
    const { active, enginePid, snapshot: s } = await exchange(pipe, { op: "status" });
    if (
      !active ||
      !counter(enginePid) ||
      !validId(s?.sessionId) ||
      !counter(s.epoch) ||
      !counter(s.revision) ||
      !counter(s.sequence) ||
      !["ready", "running"].includes(s.state)
    )
      fail("DEVICE_LOST");
    const channels = channelsOf(s);
    const identity = JSON.stringify([
      enginePid,
      s.sessionId,
      s.epoch,
      [...channels].map(([role, c]) => [role, c.channelId]),
    ]);
    return { s, channels, identity };
  }

  async function inspect(session) {
    const { s, channels, identity } = await read();
    if (session.identity !== identity) fail("EXPIRED");
    const caps = await exchange(pipe, { op: "capabilities" });
    const view = { revision: s.revision, controls: {}, meters: {}, scenes: [] };
    const edits = new Map();
    const allowed = (role) => session.grants.includes(role);
    for (const [role, c] of channels) {
      if (allowed(role + "Meter"))
        view.meters[role] =
          s.state === "running"
            ? role === "main" && Object.hasOwn(s, "levels")
              ? programLevel(s)
              : meter(c.meter ?? c)
            : null;
      if (!allowed(role) || role === "main") continue;
      const param = operations[role];
      const cap = (c.capabilities ?? caps)?.[param];
      const { min, max, step } = params.get(param);
      const range = cap?.range;
      const value = c.params?.[param];
      if (
        cap?.supported !== true ||
        !["not-required", "granted"].includes(cap.authorization) ||
        !Array.isArray(range) ||
        range.length !== 3 ||
        !range.every(Number.isFinite) ||
        range[0] < min ||
        range[1] > max ||
        range[2] < step ||
        !inRange(value, range) ||
        !inRange(value, [min, max, step])
      )
        continue;
      view.controls[role] = { value, range, locked: s.emergency !== false || s.state !== "running" };
      edits.set(role, (v) => {
        if (view.controls[role].locked) fail("PERMISSION_DENIED");
        if (!inRange(v, range) || !inRange(v, [min, max, step])) fail("INVALID_PARAM");
        return { channelId: c.channelId, param, value: v };
      });
    }

    // 只召回宿主发布的纯参数场景。逐项复用通道授权，整批排除路由、设备、录制等副作用。
    const scenes = [];
    if (allowed("scene") && Array.isArray(s.scenes)) {
      for (const scene of s.scenes.slice(0, 32)) {
        if (
          !Array.isArray(scene?.edits) ||
          !scene.edits.length ||
          scene.edits.length > edits.size ||
          Object.keys(scene).some((k) => !["id", "name", "edits"].includes(k))
        )
          continue;
        const batch = [];
        const preview = {};
        for (const entry of scene.edits) {
          const role = [...edits.keys()].find(
            (k) => channels.get(k).channelId === entry?.channelId && operations[k] === entry.param,
          );
          if (!role || Object.keys(entry).length !== 3 || batch.some((e) => e.channelId === entry.channelId)) break;
          try {
            batch.push(edits.get(role)(entry.value));
            preview[role] = entry.value;
          } catch {
            break;
          }
        }
        if (batch.length !== scene.edits.length) continue;
        scenes.push(batch);
        view.scenes.push(preview);
      }
    }
    return { s, view, edits, scenes };
  }

  async function change(session, body, check) {
    const { s, view, edits, scenes } = await inspect(session);
    if (!check()) fail("EXPIRED");
    if (body.revision !== s.revision) fail("REVISION_CONFLICT");
    const { action, value } = body;
    if (!session.grants.includes(action)) fail("PERMISSION_DENIED");
    let batch;
    if (action === "scene") {
      if (!Number.isSafeInteger(value) || !scenes[value] || JSON.stringify(view.scenes) !== session.scenes)
        fail("REVISION_CONFLICT");
      batch = scenes[value];
    } else {
      if (!edits.has(action)) fail("UNSUPPORTED");
      batch = [edits.get(action)(value)];
    }
    const requestId = randomUUID();
    const command = {
      version: 1,
      requestId,
      sessionId: s.sessionId,
      epoch: s.epoch,
      baseRevision: s.revision,
      operation: "applyTransaction",
      args: { edits: batch },
    };
    const receipt = await exchange(pipe, { op: "command", command }, null, check);
    function verify(r) {
      if (
        r?.requestId !== requestId ||
        r.epoch !== s.epoch ||
        r.status !== "applied" ||
        r.revision !== s.revision + 1 ||
        typeof r.appliedFrame !== "string" ||
        !/^(0|[1-9]\d{0,19})$/.test(r.appliedFrame) ||
        !batch.every((e) => r.effectiveValues?.[e.param] === e.value)
      )
        fail("INCOMPLETE_SESSION");
      return { status: "applied", revision: r.revision };
    }
    if (receipt?.status !== "accepted") return verify(receipt);
    if (receipt.requestId !== requestId || receipt.epoch !== s.epoch || receipt.baseRevision !== s.revision)
      fail("INCOMPLETE_SESSION");
    const pending = { status: "accepted" };
    session.pending = pending;
    void exchange(pipe, { op: "watch", after: s.sequence }, requestId)
      .then(verify)
      .then((result) => Object.assign(pending, result))
      .catch((error) => {
        pending.status = error.message === "REVISION_CONFLICT" ? error.message : "INCOMPLETE_SESSION";
      });
    return { status: "accepted" };
  }
  return { read, inspect, change };
}
