/**
 * 有状态增量 JSON 词法解析：
 *
 * - 只解出顶层唯一 `reply` 字符串的可确定前缀；不展示 `plan`、不转发推理字段。
 * - 正确处理嵌套、转义引号、换行、反斜杠、Unicode 转义与代理对、字段乱序和重复键。
 * - 重复顶层 `reply` 或非法转义会标记失效，调用方必须丢弃该段草稿。
 */

/**
 * 检测 JSON 对象内的重复键（含嵌套对象）。语法非法时返回 false。
 *
 * @param text JSON 文本
 * @returns 是否存在重复键
 */
export function hasDuplicateKeys(text: string): boolean {
  let pos = 0;
  let duplicate = false;
  const length = text.length;
  const skipWs = (): void => {
    while (pos < length && /\s/.test(text[pos]!)) pos += 1;
  };
  const readString = (): string | null => {
    if (text[pos] !== '"') return null;
    pos += 1;
    let output = "";
    while (pos < length) {
      const char = text[pos]!;
      if (char === '"') {
        pos += 1;
        return output;
      }
      if (char === "\\") {
        pos += 1;
        if (pos >= length) return null;
        const escape = text[pos]!;
        pos += 1;
        if (escape === "u") {
          const hex = text.slice(pos, pos + 4);
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
          output += String.fromCharCode(parseInt(hex, 16));
          pos += 4;
        } else if ('"\\/bfnrt'.includes(escape)) {
          output += JSON.parse(`"\\${escape}"`);
        } else {
          return null;
        }
        continue;
      }
      if (char.charCodeAt(0) < 0x20) return null;
      output += char;
      pos += 1;
    }
    return null;
  };
  const parseValue = (): boolean => {
    skipWs();
    if (pos >= length) return false;
    const char = text[pos]!;
    if (char === '"') return readString() !== null;
    if (char === "{") return parseObject();
    if (char === "[") {
      pos += 1;
      skipWs();
      if (text[pos] === "]") {
        pos += 1;
        return true;
      }
      for (;;) {
        if (!parseValue()) return false;
        skipWs();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          return true;
        }
        return false;
      }
    }
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(pos));
    if (!match) return false;
    pos += match[0].length;
    return true;
  };
  const parseObject = (): boolean => {
    if (text[pos] !== "{") return false;
    pos += 1;
    const keys = new Set<string>();
    skipWs();
    if (text[pos] === "}") {
      pos += 1;
      return true;
    }
    for (;;) {
      skipWs();
      const key = readString();
      if (key === null) return false;
      if (keys.has(key)) duplicate = true;
      keys.add(key);
      skipWs();
      if (text[pos] !== ":") return false;
      pos += 1;
      if (!parseValue()) return false;
      skipWs();
      if (text[pos] === ",") {
        pos += 1;
        continue;
      }
      if (text[pos] === "}") {
        pos += 1;
        return true;
      }
      return false;
    }
  };
  skipWs();
  if (text[pos] !== "{") return false;
  const valid = parseObject();
  if (!valid) return false;
  return duplicate;
}

/** reply 提取器。 */
export interface ReplyExtractor {
  push(chunk: string): string;
  finish(): { readonly text: string; readonly duplicate: boolean; readonly invalid: boolean };
  reset(): void;
  readonly text: string;
  readonly duplicate: boolean;
  readonly invalid: boolean;
}

/**
 * 创建顶层 reply 增量提取器。
 *
 * @returns 提取器
 */
export function createReplyExtractor(): ReplyExtractor {
  let started = false;
  let finished = false;
  let depth = 0;
  let topExpectKey = false;
  let lastTopKey: string | null = null;
  let awaitingReplyValue = false;
  let seenReplyKey = false;
  let replyDone = false;
  let duplicateReply = false;
  let invalid = false;
  let inString = false;
  let stringKind: "key" | "reply" | "other" = "other";
  let stringChars = "";
  let unicodeBuffer = "";
  let escapeState: "none" | "afterBackslash" | "unicode" = "none";
  let pendingHigh = "";
  let emitted = "";

  let source = "";

  const emitUnit = (unit: string, output: string[]): void => {
    if (pendingHigh) {
      const high = pendingHigh;
      const code = unit.charCodeAt(0);
      if (unit.length === 1 && code >= 0xdc00 && code <= 0xdfff) {
        pendingHigh = "";
        output.push(high + unit);
        return;
      }
      pendingHigh = "";
      invalid = true;
      return;
    }
    if (unit.length === 1) {
      const code = unit.charCodeAt(0);
      if (code >= 0xdc00 && code <= 0xdfff) {
        invalid = true;
        return;
      }
      if (code >= 0xd800 && code <= 0xdbff) {
        pendingHigh = unit;
        return;
      }
    }
    output.push(unit);
  };

  const startString = (kind: "key" | "reply" | "other"): void => {
    inString = true;
    stringKind = kind;
    stringChars = "";
    unicodeBuffer = "";
    escapeState = "none";
  };

  const endString = (): void => {
    inString = false;
    if (stringKind === "key") {
      if (depth === 1) {
        lastTopKey = stringChars;
        if (stringChars === "reply") {
          if (seenReplyKey) duplicateReply = true;
          seenReplyKey = true;
        }
        topExpectKey = false;
      }
      return;
    }
    if (stringKind === "reply") {
      replyDone = true;
      awaitingReplyValue = false;
    }
    stringChars = "";
  };

  const push = (chunk: string): string => {
    if (invalid || duplicateReply) return "";
    source += chunk;
    if (finished) {
      if (chunk.trim()) invalid = true;
      return "";
    }
    const output: string[] = [];
    for (let index = 0; index < chunk.length; index += 1) {
      const char = chunk[index]!;
      if (!started) {
        if (/\s/.test(char)) continue;
        if (char === "{") {
          started = true;
          depth = 1;
          topExpectKey = true;
          continue;
        }
        invalid = true;
        break;
      }
      if (invalid || duplicateReply) break;
      if (finished) {
        if (chunk.slice(index).trim()) invalid = true;
        break;
      }
      if (inString) {
        if (char.charCodeAt(0) < 32) {
          invalid = true;
          break;
        }
        if (escapeState === "unicode") {
          unicodeBuffer += char;
          if (unicodeBuffer.length === 4) {
            if (!/^[0-9a-fA-F]{4}$/.test(unicodeBuffer)) {
              invalid = true;
              break;
            }
            const unit = String.fromCharCode(parseInt(unicodeBuffer, 16));
            escapeState = "none";
            unicodeBuffer = "";
            if (stringKind === "key") {
              if (stringChars.length < 64) stringChars += unit;
            } else if (stringKind === "reply") {
              emitUnit(unit, output);
            }
          }
          continue;
        }
        if (escapeState === "afterBackslash") {
          escapeState = "none";
          if (char === "u") {
            escapeState = "unicode";
            unicodeBuffer = "";
            continue;
          }
          const map: Record<string, string> = {
            '"': '"',
            "\\": "\\",
            "/": "/",
            b: "\b",
            f: "\f",
            n: "\n",
            r: "\r",
            t: "\t",
          };
          const decoded = map[char];
          if (decoded === undefined) {
            invalid = true;
            break;
          }
          if (stringKind === "key") {
            if (stringChars.length < 64) stringChars += decoded;
          } else if (stringKind === "reply") {
            emitUnit(decoded, output);
          }
          continue;
        }
        if (char === "\\") {
          escapeState = "afterBackslash";
          continue;
        }
        if (char === '"') {
          if (pendingHigh) invalid = true;
          endString();
          continue;
        }
        if (stringKind === "key") {
          if (stringChars.length < 64) stringChars += char;
        } else if (stringKind === "reply") {
          emitUnit(char, output);
        }
        continue;
      }
      // 非字符串状态。
      if (char === '"') {
        if (depth === 1 && topExpectKey) startString("key");
        else if (depth === 1 && awaitingReplyValue) {
          awaitingReplyValue = false;
          if (!replyDone) startString("reply");
          else startString("other");
        } else startString("other");
        continue;
      }
      if (char === "{") {
        depth += 1;
        if (depth === 1) topExpectKey = true;
        awaitingReplyValue = false;
        continue;
      }
      if (char === "[") {
        if (depth === 1) {
          topExpectKey = false;
          awaitingReplyValue = false;
        }
        depth += 1;
        continue;
      }
      if (char === "}" || char === "]") {
        depth -= 1;
        if (depth === 0) finished = true;
        continue;
      }
      if (char === ",") {
        if (depth === 1) {
          topExpectKey = true;
          lastTopKey = null;
          awaitingReplyValue = false;
        }
        continue;
      }
      if (char === ":") {
        if (depth === 1 && lastTopKey === "reply") awaitingReplyValue = true;
        continue;
      }
      if (/\s/.test(char)) continue;
      // 顶层 reply 值不是字符串：取消等待。
      if (depth === 1 && awaitingReplyValue) {
        awaitingReplyValue = false;
      }
    }
    if (output.length > 0) {
      const text = output.join("");
      emitted += text;
      return text;
    }
    return "";
  };

  return {
    push,
    finish() {
      try {
        const parsed = JSON.parse(source);
        invalid ||= !finished || !!pendingHigh || (seenReplyKey && parsed.reply !== emitted);
        duplicateReply ||= hasDuplicateKeys(source);
      } catch {
        invalid = true;
      }
      return { text: emitted, duplicate: duplicateReply, invalid };
    },
    reset() {
      source = "";
      started = false;
      finished = false;
      depth = 0;
      topExpectKey = false;
      lastTopKey = null;
      awaitingReplyValue = false;
      seenReplyKey = false;
      replyDone = false;
      duplicateReply = false;
      invalid = false;
      inString = false;
      stringKind = "other";
      stringChars = "";
      unicodeBuffer = "";
      escapeState = "none";
      pendingHigh = "";
      emitted = "";
    },
    get text() {
      return emitted;
    },
    get duplicate() {
      return duplicateReply;
    },
    get invalid() {
      return invalid;
    },
  };
}
