import { EvidenceError, requireObject, rejectDerivedFields } from "./errors.mjs";

export function need(condition, path, reason = "缺失或无效的原始观测") {
  if (!condition) throw new EvidenceError("INVALID_EVIDENCE", reason, `T08.${path}`);
}

// 封闭字段表，避免成功标志、额外副作用和模拟来源混入已核验记录。
export function record(value, keys, path) {
  requireObject(value, path);
  rejectDerivedFields(value, path);
  const names = keys.split(" ");
  for (const key of names) need(Object.hasOwn(value, key), `${path}.${key}`);
  for (const key of Object.keys(value)) need(names.includes(key), `${path}.${key}`, "未知字段");
}

export function list(value, path, count) {
  need(Array.isArray(value) && (count === undefined ? value.length > 0 : value.length === count), path, "样本数量不符");
  return value;
}

export function unique(set, value, path) {
  need(typeof value === "string" && value.trim() && !set.has(value), path, "空或重复标识");
  set.add(value);
}

export function frame(value, path) {
  need(typeof value === "string" && /^(0|[1-9]\d*)$/.test(value), path);
  return BigInt(value);
}

export function metrics() {
  const checks = [];
  function check(metric, actual, operator = "<=", threshold = 0) {
    need(Number.isFinite(actual), metric);
    checks.push({
      metric,
      actual,
      operator,
      threshold,
      pass: operator === "<=" ? actual <= threshold : actual >= threshold,
    });
  }
  return { checks, check };
}
