import { describe, expect, it } from "vitest";
import { AudioLensError } from "../../src/core/errors";
import { buildParamsExport } from "../../src/core/export/params";
import { createDefaultState } from "../../src/core/params/defaults";
import { PARAM_KEYS } from "../../src/core/params/schema/index";
import type { ParamState } from "../../src/core/params/types";

/**
 * 构造带自定义来源的状态。
 *
 * @returns 参数状态
 */
function stateWithUserValue(): ParamState {
  const state = createDefaultState();
  state["loudness.targetLufs"] = { value: -14, source: "user", reason: "用户手动修改" };
  state["eq.target"] = { value: [...(state["eq.target"]?.value as number[])], source: "model", reason: "诊断推导" };
  return state;
}

describe("buildParamsExport", () => {
  it("导出全量参数、来源与理由，键按字典序排序", () => {
    const exported = buildParamsExport(stateWithUserValue(), "课堂录音.wav");
    expect(exported.fileName).toBe("课堂录音-params.json");
    const parsed = JSON.parse(exported.text) as {
      schemaVersion: number;
      name: string;
      note: string;
      createdBy: string;
      params: Record<string, { value: unknown; source: string; reason: string | null }>;
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.name).toBe("课堂录音");
    expect(parsed.note).toBe("");
    expect(parsed.createdBy).toBe("user");
    expect(Object.keys(parsed.params)).toEqual([...PARAM_KEYS].sort());
    expect(Object.keys(parsed.params)).toHaveLength(PARAM_KEYS.length);
    expect(parsed.params["loudness.targetLufs"]).toEqual({
      value: -14,
      source: "user",
      reason: "用户手动修改",
    });
    expect(parsed.params["eq.target"]?.source).toBe("model");
    expect(exported.byteLength).toBe(new TextEncoder().encode(exported.text).length);
    expect(exported.byteLength).toBeLessThanOrEqual(1048576);
  });

  it("支持自定义名称、备注与创建者", () => {
    const exported = buildParamsExport(createDefaultState(), "采访.wav", "采访-保守", "只切不加", "default");
    const parsed = JSON.parse(exported.text) as { name: string; note: string; createdBy: string };
    expect(parsed.name).toBe("采访-保守");
    expect(parsed.note).toBe("只切不加");
    expect(parsed.createdBy).toBe("default");
    expect(exported.fileName).toBe("采访-params.json");
  });

  it("非法状态被拒绝", () => {
    const state = createDefaultState();
    delete state["eq.target"];
    expect(() => buildParamsExport(state, "a.wav")).toThrowError(AudioLensError);
  });

  it("超过大小限制被拒绝", () => {
    const state = createDefaultState();
    state["global.locale"] = { value: "zh-CN", source: "user", reason: "长".repeat(1100000) };
    expect(() => buildParamsExport(state, "a.wav")).toThrowError(AudioLensError);
  });

  it("源文件名为空时使用 audio", () => {
    const exported = buildParamsExport(createDefaultState(), null);
    expect(exported.fileName).toBe("audio-params.json");
    const parsed = JSON.parse(exported.text) as { name: string };
    expect(parsed.name).toBe("audio");
  });
});
