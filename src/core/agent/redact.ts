import { hasDuplicateKeys } from "./stream-json";

const path =
  /(?:[a-z]:[\\/]|\\\\|\/(?:home|users|mnt|tmp|var|private|volumes|root|media|storage)\/|(?:https?|file):\/\/|blob:|data:audio)[^，。；！？\r\n]*?(?=\s+(?:token|api[_-]?key|bearer|sk-|oc_sk_)|[，。；！？\r\n]|$)/gi;
const credential =
  /(?:oc_sk_|sk-|Bearer\s+|(?:api[_-]?key|(?:approval|access|refresh)?[_-]?token|session[_-]?id|authorization)\s*["']?\s*[:=]\s*(?:Bearer\s+)?)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s，。；！？]+)|device[_-]?(?:id|name)\s*["']?\s*[:=]\s*[^，。；！？\r\n]+/gi;
const hidden =
  /(?:<\/?(?:think(?:ing)?|analysis|reasoning)\b|(?:reasoning(?:[_-]?content)?|thinking|analysis|system[_-]?prompt|chain[_-]?of[_-]?thought)["']?\s*[:=])[\s\S]*/i;

export function sanitizeText(text: string, key = ""): string {
  const safe = key ? text.replaceAll(key, "[已隐藏]") : text;
  return safe.replace(hidden, "[已隐藏]").replace(path, "[路径]").replace(credential, "[已隐藏]");
}

/** 未决词元由总正文限额约束，不按固定长度强行截断。普通中文可立即发送。 */
export function createStreamingRedactor(key = "") {
  let pending = "";
  let hold = false;
  function flush() {
    const out = sanitizeText(pending, key);
    pending = "";
    hold = false;
    return out;
  }
  function push(chunk: string) {
    pending += chunk;
    if (pending.length > 20000) throw new RangeError("CONTENT_TOO_LONG");
    if (hold || !chunk) return "";
    // 路径、带空格的令牌、私有标签和任意目录密钥均可能跨越分隔符。
    const marker = pending.search(/[a-z0-9_./\\<@+-]/i);
    const keyStart = key ? pending.indexOf(key[0]!) : -1;
    let cut = marker < 0 ? pending.length : marker;
    if (keyStart >= 0) cut = Math.min(cut, keyStart);
    if (cut < pending.length) {
      const rest = pending.slice(cut);
      if (rest.includes("<") || hidden.test(rest) || (key && /[，。；！？]/.test(key))) hold = true;
      else {
        const ends = rest.match(/[，。；！？]/g);
        if (ends) cut += rest.lastIndexOf(ends[ends.length - 1]!) + 1;
        if (pending.length - cut > 1024) hold = true;
      }
    }
    const ready = pending.slice(0, cut);
    pending = pending.slice(cut);
    return sanitizeText(ready, key);
  }
  return { push, flush, pendingLength: () => pending.length };
}

const privateField =
  /^(?:reasoning.*|thinking.*|analysis|chainofthought|thoughts?|cot|private.*|hidden.*|system(?:prompt)?|prompt|developer|apikey|.*token|authorization|device(?:id|name)|pcm|blob|audiourl|filepath|rawchunk)$/i;

/** 保留原始合法协议的字面形式。拒绝私有字段，避免删字段后将非法指令变成合法指令。 */
export function checkedContent(raw: unknown, key = "", strict = true): string | null {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 20000) return null;
  try {
    if (!strict && !raw.trimStart().startsWith("{")) {
      if (/[{}]|reasoning[_-]?content|<think/i.test(raw)) return null;
      const safe = sanitizeText(raw, key);
      return safe.length <= 20000 ? safe : null;
    }
    if (hasDuplicateKeys(raw)) return null;
    let changed = false;
    const value: unknown = JSON.parse(raw, (field, entry: unknown) => {
      if (
        /[\ud800-\udfff]/u.test(field) ||
        (privateField.test(field.replace(/[^a-z]/gi, "")) && !(field === "approvalToken" && entry === "pending")) ||
        sanitizeText(field, key) !== field ||
        (typeof entry === "number" && !Number.isFinite(entry))
      )
        throw new Error("INVALID_RESPONSE");
      if (typeof entry !== "string") return entry;
      if (/[\ud800-\udfff]/u.test(entry)) throw new Error("INVALID_RESPONSE");
      const safe = sanitizeText(entry, key);
      if (safe !== entry) changed = true;
      return safe;
    });
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const clean = changed ? JSON.stringify(value) : raw;
    return clean.length <= 20000 && !(key && clean.includes(key)) ? clean : null;
  } catch {
    return null;
  }
}
