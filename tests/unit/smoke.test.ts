import { describe, expect, it } from "vitest";
import { AudioLensError, isAudioLensError, toAudioLensError } from "../../src/core/errors";
import { clearLogEntries, getLogEntries, logInfo, logWarn } from "../../src/core/log";

describe("工程基线 smoke", () => {
  it("AudioLensError 保留错误码与上下文", () => {
    const error = new AudioLensError("UNSUPPORTED_FORMAT", "格式不支持", { fileName: "a.txt" });
    expect(error.code).toBe("UNSUPPORTED_FORMAT");
    expect(error.message).toBe("格式不支持");
    expect(error.details).toEqual({ fileName: "a.txt" });
    expect(isAudioLensError(error)).toBe(true);
  });

  it("toAudioLensError 收敛普通异常", () => {
    const error = toAudioLensError(new Error("boom"), "DECODE_FAILED");
    expect(error.code).toBe("DECODE_FAILED");
    expect(error.message).toBe("boom");
  });

  it("结构化日志按顺序记录并可清空", () => {
    clearLogEntries();
    logInfo("test.info", { a: 1 });
    logWarn("test.warn", { b: 2 });
    const entries = getLogEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.event).toBe("test.info");
    expect(entries[1]?.level).toBe("warn");
    clearLogEntries();
    expect(getLogEntries()).toHaveLength(0);
  });
});
