import { describe, expect, it } from "vitest";
import { paramsExportFileName, sanitizeBaseName, wavExportFileName } from "../../src/core/export/filename";

describe("sanitizeBaseName", () => {
  it("移除路径分隔符", () => {
    expect(sanitizeBaseName("a/b\\c.wav")).toBe("abc");
    expect(sanitizeBaseName("/tmp/录音.wav")).toBe("tmp录音");
  });

  it("移除控制字符", () => {
    expect(sanitizeBaseName("a\u0000b\u001fc.wav")).toBe("abc");
  });

  it("移除 Windows 非法字符", () => {
    expect(sanitizeBaseName('a<>:"|?*b.wav')).toBe("ab");
  });

  it("去除首尾空白与点号", () => {
    expect(sanitizeBaseName("  ..name..  ")).toBe("name");
    expect(sanitizeBaseName("...")).toBe("audio");
  });

  it("空字符串回退 audio", () => {
    expect(sanitizeBaseName("")).toBe("audio");
    expect(sanitizeBaseName("///")).toBe("audio");
  });

  it("截断到 120 字符", () => {
    const name = `${"长".repeat(300)}.wav`;
    const result = sanitizeBaseName(name);
    expect(result).toHaveLength(120);
  });

  it("不使用原扩展名", () => {
    expect(sanitizeBaseName("课堂录音.WAV")).toBe("课堂录音");
    expect(sanitizeBaseName("a.b.c.wav")).toBe("a.b.c");
  });

  it("生成导出文件名", () => {
    expect(wavExportFileName("课堂录音.wav")).toBe("课堂录音-audiolens.wav");
    expect(paramsExportFileName("课堂录音.wav")).toBe("课堂录音-params.json");
    expect(wavExportFileName(null)).toBe("audio-audiolens.wav");
    expect(paramsExportFileName(null)).toBe("audio-params.json");
  });
});
