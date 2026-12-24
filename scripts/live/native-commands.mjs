import { frame } from "./native-recording.mjs";

export function editValidator(dict) {
  const definitions = new Map(dict.map((param) => [param.id, param]));
  return (name, value, rate) => {
    const c = definitions.get(name);
    return (
      c &&
      Number.isFinite(value) &&
      value >= c.min &&
      value <= c.max &&
      (!name.endsWith(".hz") || value <= rate * 0.45) &&
      Math.abs(Math.round(value / c.step) * c.step - value) <= 1e-6
    );
  };
}

// 限制应用消息的嵌套深度，避免无效命令破坏进程管道的 JSON 分帧。
export function validCommand(command) {
  if (typeof command !== "object" || !command) return false;
  const stack = [[command, 0]];
  while (stack.length) {
    const [value, depth] = stack.pop();
    if (depth > 4 || (typeof value === "number" && !Number.isFinite(value))) return false;
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value)) stack.push([item, depth + 1]);
    }
  }
  return true;
}

const sameValues = (a, b) =>
  !!a && !!b && Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([k, v]) => b[k] === v);

export function checkedApplied(s, receipt, lastApplied, pending, validEdit) {
  const edits = Object.entries(receipt.effectiveValues ?? {});
  if (
    s.state !== "running" ||
    receipt.status !== "applied" ||
    !frame(receipt.appliedFrame) ||
    BigInt(receipt.appliedFrame) <= lastApplied ||
    !Number.isSafeInteger(receipt.revision) ||
    receipt.epoch !== s.epoch ||
    receipt.revision !== s.revision + 1 ||
    typeof receipt.requestId !== "string" ||
    !/^[A-Za-z0-9_-]{1,80}$/.test(receipt.requestId) ||
    !edits.length ||
    !edits.every(([k, v]) => Object.hasOwn(s.params, k) && validEdit(k, v, s.rate))
  )
    throw new Error("INCOMPLETE_SESSION");
  const before = Object.fromEntries(edits.map(([k]) => [k, s.params[k]]));
  // 历史事务只有在目标补丁原样生效时才能移动游标，异步拒绝不消耗历史。
  const match = pending?.id === receipt.requestId;
  if (match && !sameValues(pending.expected, receipt.effectiveValues)) throw new Error("INCOMPLETE_SESSION");
  return { before, match };
}

export function validMuteReceipt(s, result) {
  return (
    result.emergency === true &&
    result.status === "applied" &&
    frame(result.appliedFrame) &&
    result.epoch === s.epoch &&
    result.revision === s.revision
  );
}

export function validEndReceipt(s, result) {
  return (
    result.state === "idle" &&
    frame(result.frame) &&
    BigInt(result.frame) >= BigInt(s.frame) &&
    (!s.takeover || (result.restored === true && !s.emergency)) &&
    result.restored !== false
  );
}

export function capabilitiesFor(dict, data) {
  const snapshot = data.snapshot;
  const apo = snapshot.mode === "apo" ? snapshot.apo : null;
  return Object.fromEntries(
    dict.map(({ id, min, max, step }) => {
      const enabled = data.enabled.includes(id);
      if (apo) {
        // APO 后端只声明组件已接入时参数才可写；未加载/空闲/故障时如实给出原因码。
        const supported = enabled && apo.attached === true;
        const reasonCode = supported ? null : !enabled ? "UNSUPPORTED" : (apo.reasonCode ?? "UNSUPPORTED");
        return [
          id,
          {
            supported,
            range: [min, max, step],
            reasonCode,
            backend: "apo",
            authorization: "not-required",
          },
        ];
      }
      const supported = enabled;
      const upper = id.endsWith(".hz") ? Math.min(max, 0.45 * snapshot.rate) : max;
      return [
        id,
        {
          supported,
          range: [min, upper, step],
          reasonCode: supported ? null : "UNSUPPORTED",
          backend: "wasapi",
          authorization: "not-required",
        },
      ];
    }),
  );
}
