import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { createStreamingRedactor, checkedContent } from "../src/core/agent/redact";
import { readEvents, STREAM_ERRORS } from "../src/core/agent/sse";
import { createReplyExtractor, hasDuplicateKeys } from "../src/core/agent/stream-json";

/** 只接受首选项，允许多候选乱序和无 index 的单选项兼容包。 */
export function primaryChoice(packet: unknown) {
  if (
    !packet ||
    typeof packet !== "object" ||
    !("choices" in packet) ||
    !Array.isArray(packet.choices) ||
    ("error" in packet && packet.error)
  )
    throw new Error("UPSTREAM_ERROR");
  const choices = packet.choices;
  const matches = choices.filter(
    (choice) =>
      choice &&
      typeof choice === "object" &&
      (choice.index === 0 || (choices.length === 1 && choice.index === undefined)),
  );
  if (matches.length > 1) throw new Error("STREAM_INVALID");
  return matches[0] as Record<string, unknown> | undefined;
}

export async function forwardStream(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
  signal: AbortSignal,
  key: string,
) {
  const id = `srv-${randomUUID()}`;
  let seq = 0;
  const frame = (event: Record<string, string>) => `data: ${JSON.stringify({ id, seq: ++seq, ...event })}\n\n`;
  async function write(event: Record<string, string>) {
    signal.throwIfAborted();
    // 同包内的下一事件也必须等下行恢复可写。
    if (!res.write(frame(event))) await once(res, "drain", { signal });
  }
  const extractor = createReplyExtractor();
  const redactor = createStreamingRedactor(key);
  let raw = "";
  let reasoning = false;
  let stopped = false;
  let sent = "";
  let mode: "detect" | "json" | "text" = "detect";
  let pending = "";
  let fenced = false;
  let hold = "";
  let jsonSource = "";
  async function sendText(text: string) {
    if (!text) return;
    sent += text;
    if (sent.length > 20000) throw new Error("CONTENT_TOO_LONG");
    await write({ kind: "reply.delta", text });
  }
  async function feedJson(text: string) {
    if (!text) return;
    jsonSource += text;
    const delta = extractor.push(text);
    if (extractor.invalid || extractor.duplicate) throw new Error("STREAM_INVALID");
    await sendText(redactor.push(delta));
  }
  async function feedChunk(chunk: string): Promise<void> {
    if (!chunk) return;
    if (mode === "text") {
      await sendText(redactor.push(chunk));
      return;
    }
    if (mode === "json") {
      if (!fenced) {
        await feedJson(chunk);
        return;
      }
      // 围栏流尾部保留 16 字符，避免把闭合 ``` 送入 JSON 解析器。
      hold += chunk;
      if (hold.length <= 16) return;
      const ready = hold.slice(0, -16);
      hold = hold.slice(-16);
      await feedJson(ready);
      return;
    }
    pending += chunk;
    const trimmed = pending.trimStart();
    if (!trimmed) return;
    if (trimmed[0] === "{") {
      mode = "json";
      const part = trimmed;
      pending = "";
      await feedJson(part);
      return;
    }
    if (trimmed.startsWith("```")) {
      const newline = trimmed.indexOf("\n");
      if (newline < 0 && trimmed.length < 128) return;
      const firstLine = newline >= 0 ? trimmed.slice(0, newline).replace(/\r$/, "") : trimmed;
      if (newline >= 0 && /^```(?:json)?\s*$/i.test(firstLine)) {
        mode = "json";
        fenced = true;
        const part = trimmed.slice(newline + 1);
        pending = "";
        await feedChunk(part);
        return;
      }
    }
    // 纯文本建议只生成 reply 终帧，永远不带 plan，不可能触发工具执行。
    mode = "text";
    pending = "";
    await sendText(redactor.push(trimmed));
  }
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store, no-transform",
    "X-Accel-Buffering": "no",
    "X-Request-Id": id,
  });
  res.flushHeaders();
  try {
    for await (const { event, data } of readEvents(body, signal)) {
      if (event === "error") throw new Error("UPSTREAM_ERROR");
      if (data.trim() === "[DONE]") break;
      if (hasDuplicateKeys(data)) throw new Error("STREAM_INVALID");
      const choice = primaryChoice(JSON.parse(data));
      if (!choice) continue;
      const { delta = {}, finish_reason: reason } = choice;
      if (reason === "length") throw new Error("TRUNCATED");
      if (
        stopped ||
        (reason !== undefined && reason !== null && reason !== "stop") ||
        !delta ||
        typeof delta !== "object" ||
        Array.isArray(delta)
      )
        throw new Error("STREAM_INVALID");
      const fields = delta as Record<string, unknown>;
      const content = fields.content;
      if (
        (fields.role !== undefined && fields.role !== "assistant") ||
        fields.refusal ||
        fields.tool_calls ||
        fields.function_call ||
        (content !== undefined && content !== null && typeof content !== "string")
      )
        throw new Error("INVALID_RESPONSE");
      const thinking = [fields.reasoning_content, fields.reasoning, fields.thinking].some(
        (value) => typeof value === "string" && value.trim(),
      );
      if (!reasoning && !raw && (thinking || fields.reasoning_start === true || event === "reasoning_start")) {
        reasoning = true;
        await write({ kind: "phase", stage: "reasoning" });
      }
      if (reasoning && !sent && (fields.reasoning_end === true || event === "reasoning_end" || content)) {
        reasoning = false;
        await write({ kind: "phase", stage: "request" });
      }
      if (typeof content === "string" && content) {
        if (raw.length + content.length > 20000) throw new Error("CONTENT_TOO_LONG");
        raw += content;
        await feedChunk(content);
      }
      stopped = reason === "stop";
    }
    if (!stopped) throw new Error("STREAM_INCOMPLETE");
    if (mode === "detect") {
      if (!pending.trim()) throw new Error("INVALID_RESPONSE");
      await feedChunk(pending);
    }
    if ((mode as string) === "text") {
      const tail = redactor.flush();
      const reply = sent + tail;
      if (!reply.trim()) throw new Error("INVALID_RESPONSE");
      await sendText(tail);
      signal.throwIfAborted();
      res.end(frame({ kind: "final", content: JSON.stringify({ reply }) }));
      return;
    }
    if (fenced) {
      const end = hold.replace(/\r?\n?```\s*$/, "");
      hold = "";
      await feedJson(end);
    }
    const content = checkedContent(jsonSource, key);
    if (!content || extractor.finish().invalid) throw new Error("INVALID_RESPONSE");
    const tail = redactor.flush();
    const { reply, plan } = JSON.parse(content);
    if ((reply === undefined && !plan) || (reply !== undefined && reply !== sent + tail))
      throw new Error("INVALID_RESPONSE");
    await sendText(tail);
    signal.throwIfAborted();
    res.end(frame({ kind: "final", content }));
  } catch (error) {
    const code = signal.aborted
      ? "TIMEOUT"
      : error instanceof Error && STREAM_ERRORS.has(error.message)
        ? error.message
        : "STREAM_INVALID";
    if (!res.destroyed && !res.writableEnded) res.end(frame({ kind: "error", code }));
  }
}
