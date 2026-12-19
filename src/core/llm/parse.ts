/**
 * 模型输出解析：代码块剥离、JSON 提取与错误分类。
 */

/** 解析错误码。 */
export type ParseErrorCode = "EMPTY_RESPONSE" | "NO_JSON_OBJECT" | "INVALID_JSON";

/** 解析成功。 */
export interface ParseSuccess {
  /** 成功标记。 */
  readonly ok: true;
  /** 解析值。 */
  readonly value: unknown;
}

/** 解析失败。 */
export interface ParseFailure {
  /** 失败标记。 */
  readonly ok: false;
  /** 错误码。 */
  readonly code: ParseErrorCode;
  /** 错误说明。 */
  readonly message: string;
}

/** 解析结果。 */
export type ParseResult = ParseSuccess | ParseFailure;

/**
 * 去除 Markdown 代码块围栏。
 *
 * @param text 原始文本
 * @returns 去围栏文本
 */
export function stripCodeFence(text: string): string {
  let trimmed = text.trim();
  if (!trimmed.startsWith("```")) {
    return trimmed;
  }
  trimmed = trimmed.replace(/^```[a-zA-Z0-9_-]*[ \t]*\r?\n?/, "");
  trimmed = trimmed.replace(/```[ \t]*$/, "");
  return trimmed.trim();
}

/**
 * 提取 JSON 文本片段。
 *
 * @param text 原始文本
 * @returns JSON 文本
 */
function extractJsonText(text: string): string | null {
  const stripped = stripCodeFence(text);
  if (stripped.length === 0) {
    return null;
  }
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) {
    return null;
  }
  return stripped.slice(start, end + 1);
}

/**
 * 解析模型输出。
 *
 * @param text 原始文本
 * @returns 解析结果
 */
export function parseModelOutput(text: string): ParseResult {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { ok: false, code: "EMPTY_RESPONSE", message: "模型响应为空" };
  }
  const jsonText = extractJsonText(trimmed);
  if (jsonText === null) {
    return { ok: false, code: "NO_JSON_OBJECT", message: "响应中未找到 JSON 对象" };
  }
  try {
    return { ok: true, value: JSON.parse(jsonText) as unknown };
  } catch (error) {
    return {
      ok: false,
      code: "INVALID_JSON",
      message: error instanceof Error ? error.message : "JSON 解析失败",
    };
  }
}
