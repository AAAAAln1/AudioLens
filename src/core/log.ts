/**
 * 结构化运行记录。
 *
 * 约束：整个代码库中 console 仅允许出现在本文件；本文件默认不向 console 输出，
 * 只保留有界内存记录，供 UI 与测试读取。
 */

/** 日志级别。 */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** 单条结构化日志。 */
export interface LogEntry {
  /** 单调递增序号。 */
  readonly sequence: number;
  /** ISO 时间戳。 */
  readonly timestamp: string;
  /** 级别。 */
  readonly level: LogLevel;
  /** 事件名，使用点分隔。 */
  readonly event: string;
  /** 可序列化上下文。 */
  readonly data: Record<string, unknown>;
}

const MAX_ENTRIES = 1000;
let sequence = 0;
const entries: LogEntry[] = [];

/**
 * 写入一条结构化日志。
 *
 * @param level 级别
 * @param event 事件名
 * @param data 可序列化上下文
 */
export function logEvent(level: LogLevel, event: string, data: Record<string, unknown> = {}): void {
  sequence += 1;
  entries.push({
    sequence,
    timestamp: new Date().toISOString(),
    level,
    event,
    data,
  });
  if (entries.length > MAX_ENTRIES) {
    entries.splice(0, entries.length - MAX_ENTRIES);
  }
}

/**
 * 写入 info 级日志。
 *
 * @param event 事件名
 * @param data 上下文
 */
export function logInfo(event: string, data: Record<string, unknown> = {}): void {
  logEvent("info", event, data);
}

/**
 * 写入 warn 级日志。
 *
 * @param event 事件名
 * @param data 上下文
 */
export function logWarn(event: string, data: Record<string, unknown> = {}): void {
  logEvent("warn", event, data);
}

/**
 * 写入 error 级日志。
 *
 * @param event 事件名
 * @param data 上下文
 */
export function logError(event: string, data: Record<string, unknown> = {}): void {
  logEvent("error", event, data);
}

/**
 * 读取全部日志（副本，按写入顺序）。
 *
 * @returns 日志副本
 */
export function getLogEntries(): LogEntry[] {
  return entries.slice();
}

/**
 * 清空日志。
 */
export function clearLogEntries(): void {
  entries.length = 0;
  sequence = 0;
}

/**
 * 序列化日志为 JSON 字符串。
 *
 * @returns JSON 字符串
 */
export function serializeLogEntries(): string {
  return JSON.stringify(entries);
}
