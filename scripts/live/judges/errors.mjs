export class EvidenceError extends Error {
  constructor(code, message, path = "") {
    super(`${code}${path ? ` at ${path}` : ""}: ${message}`);
    this.name = "EvidenceError";
    this.code = code;
    this.path = path;
  }
}

export function requireObject(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new EvidenceError("INVALID_EVIDENCE", "expected an object", path);
  }
  return value;
}

export function requireFiniteNumber(value, path) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new EvidenceError("INVALID_EVIDENCE", "expected a finite number", path);
  }
  return value;
}

export function requirePositiveNumber(value, path) {
  const number = requireFiniteNumber(value, path);
  if (number <= 0) throw new EvidenceError("INVALID_EVIDENCE", "expected a positive number", path);
  return number;
}

export function requireNonNegativeInteger(value, path) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new EvidenceError("INVALID_EVIDENCE", "expected a non-negative safe integer", path);
  }
  return value;
}

export function rejectDerivedFields(record, path) {
  const forbidden = ["p50", "p95", "p99", "p99_9", "max", "status", "passed", "pass", "conclusion"];
  for (const key of forbidden) {
    if (Object.hasOwn(record, key)) {
      throw new EvidenceError("INVALID_EVIDENCE", "derived or self-reported fields are not accepted", `${path}.${key}`);
    }
  }
}
