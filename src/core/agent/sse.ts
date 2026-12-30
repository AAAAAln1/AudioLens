import { hasDuplicateKeys } from "./stream-json";

export interface SseEvent {
  readonly event: string | null;
  readonly data: string;
}

export const STREAM_ERRORS = new Set([
  "TIMEOUT",
  "STREAM_INCOMPLETE",
  "STREAM_INVALID",
  "STREAM_TOO_LARGE",
  "CONTENT_TOO_LONG",
  "TRUNCATED",
  "UPSTREAM_ERROR",
  "INVALID_RESPONSE",
]);

/** 按 UTF-8 字节计入未换行的字段及注释，跨块 CRLF 只结束一行。 */
export function createSseParser(onEvent: (event: SseEvent) => void) {
  const encoder = new TextEncoder();
  let line = "";
  let cr = false;
  let size = 0;
  let event: string | null = null;
  const data: string[] = [];
  function endLine() {
    if (!line) {
      if (data.length) onEvent({ event, data: data.join("\n") });
      event = null;
      size = data.length = 0;
      return;
    }
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
    if (field === "data") data.push(value);
    if (field === "event") event = value;
    line = "";
  }
  function push(chunk: string) {
    let start = 0;
    for (let i = 0; i <= chunk.length; i++) {
      const char = chunk[i];
      if (i < chunk.length && char !== "\r" && char !== "\n") continue;
      const part = chunk.slice(start, i);
      if (part) {
        cr = false;
        size += encoder.encode(part).length;
        line += part;
      }
      if (char && (line || size)) size++;
      if (size > 128 * 1024) throw new RangeError("STREAM_TOO_LARGE");
      if (!char) break;
      if (!(cr && char === "\n")) endLine();
      cr = char === "\r";
      start = i + 1;
    }
  }
  return {
    push,
    finish() {
      if (line) endLine();
      if (data.length || event) throw new Error("STREAM_INCOMPLETE");
    },
  };
}

/** 取消时主动唤醒挂起的 read，即使传输实现忽略 signal。 */
export async function* readText(body: ReadableStream<Uint8Array>, signal: AbortSignal, limit: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (signal.aborted) break;
      if (done) {
        yield decoder.decode();
        return;
      }
      limit -= value.byteLength;
      if (limit < 0) throw new RangeError("STREAM_TOO_LARGE");
      yield decoder.decode(value, { stream: true });
    }
    throw new Error("ABORTED");
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function* readEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal) {
  const queue: SseEvent[] = [];
  const parser = createSseParser((event) => queue.push(event));
  for await (const text of readText(body, signal, 4 * 1024 * 1024)) {
    parser.push(text);
    for (const event of queue) {
      if (signal.aborted) throw new Error("ABORTED");
      yield event;
    }
    queue.length = 0;
  }
  parser.finish();
}

export async function readLimitedJson(response: Response, limit: number, signal: AbortSignal) {
  if (!response.body) return null;
  let raw = "";
  for await (const chunk of readText(response.body, signal, limit)) raw += chunk;
  if (hasDuplicateKeys(raw)) throw new Error("STREAM_INVALID");
  return JSON.parse(raw);
}

export async function withAbort<T>(signal: AbortSignal, job: () => Promise<T>): Promise<T> {
  if (signal.aborted) throw new Error("ABORTED");
  let cancel: () => void = () => undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      cancel = () => reject(new Error("ABORTED"));
      signal.addEventListener("abort", cancel, { once: true });
      job().then(resolve, reject);
    });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
