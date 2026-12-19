/**
 * 结构化日志：级别包装、序号、有界内存与序列化。
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  clearLogEntries,
  getLogEntries,
  logError,
  logEvent,
  logInfo,
  logWarn,
  serializeLogEntries,
} from "../../src/core/log";

beforeEach(() => {
  clearLogEntries();
});

describe("结构化日志", () => {
  it("级别包装与默认上下文", () => {
    logEvent("debug", "custom.event");
    logInfo("info.event", { a: 1 });
    logWarn("warn.event");
    logError("error.event", { code: "X" });
    const entries = getLogEntries();
    expect(entries.map((entry) => entry.level)).toEqual(["debug", "info", "warn", "error"]);
    expect(entries.map((entry) => entry.sequence)).toEqual([1, 2, 3, 4]);
    expect(entries[0]?.data).toEqual({});
    expect(entries[3]?.data).toEqual({ code: "X" });
    for (const entry of entries) {
      expect(entry.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(entry.event).toContain(".event");
    }
  });

  it("超过 1000 条时丢弃最旧记录并保持序号递增", () => {
    for (let index = 0; index < 1005; index += 1) {
      logInfo("bulk", { index });
    }
    const entries = getLogEntries();
    expect(entries).toHaveLength(1000);
    expect(entries[0]?.data).toEqual({ index: 5 });
    expect(entries.at(-1)?.data).toEqual({ index: 1004 });
    expect(entries.at(-1)?.sequence).toBe(1005);
  });

  it("读取返回副本，清空重置序号", () => {
    logInfo("one");
    const copy = getLogEntries();
    copy.pop();
    expect(getLogEntries()).toHaveLength(1);
    clearLogEntries();
    expect(getLogEntries()).toHaveLength(0);
    logInfo("after-reset");
    expect(getLogEntries()[0]?.sequence).toBe(1);
  });

  it("序列化为合法 JSON", () => {
    logInfo("a", { n: 1 });
    logWarn("b");
    const parsed = JSON.parse(serializeLogEntries()) as Array<{ event: string; level: string }>;
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ event: "a", level: "info" });
    expect(parsed[1]).toMatchObject({ event: "b", level: "warn" });
  });
});
