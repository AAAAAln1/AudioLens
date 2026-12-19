import { describe, expect, it, vi } from "vitest";
import { createParamHistory, HISTORY_LIMIT } from "../../src/core/params/history";
import { createDefaultState } from "../../src/core/params/defaults";
import { setValue } from "../../src/core/params/store";
import type { ParamState } from "../../src/core/params/types";
import { useParamHistory } from "../../src/app/useParamHistory";

describe("参数历史栈", () => {
  it("撤销/重做往返并清空重做栈", () => {
    const history = createParamHistory();
    const a = createDefaultState();
    const b = setValue(a, "loudness.targetLufs", -14);
    history.record(a, "user", "修改目标响度");
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);
    const undone = history.undo();
    expect(undone?.summary).toBe("修改目标响度");
    expect(undone?.params["loudness.targetLufs"]?.value).toBe(-16);
    expect(history.canRedo()).toBe(true);
    const redone = history.redo();
    expect(redone?.params["loudness.targetLufs"]?.value).toBe(-16);
    expect(history.canRedo()).toBe(false);
    history.record(b, "preset", "加载 Preset");
    expect(history.canRedo()).toBe(false);
    expect(history.lastSummary()).toBe("加载 Preset");
  });

  it("上限 50：超出丢弃最旧", () => {
    const history = createParamHistory();
    const base = createDefaultState();
    for (let index = 0; index < HISTORY_LIMIT + 8; index += 1) {
      history.record(base, "user", `修改 ${index}`);
    }
    expect(history.size()).toBe(HISTORY_LIMIT);
    let last: string | null = null;
    while (history.canUndo()) {
      last = history.undo()?.summary ?? last;
    }
    expect(last).toBe("修改 8");
  });

  it("快照为深拷贝，后续修改不影响历史", () => {
    const history = createParamHistory();
    const a = createDefaultState();
    history.record(a, "user", "快照");
    a["loudness.targetLufs"] = { value: -9, source: "user", reason: null };
    const entry = history.undo();
    expect(entry?.params["loudness.targetLufs"]?.value).toBe(-16);
  });
});

describe("useParamHistory", () => {
  it("撤销与重做写入参数并标记结果失效", () => {
    let params: ParamState = createDefaultState();
    const invalidated: string[] = [];
    const host = {
      getParams: (): ParamState => params,
      setParams: (next: ParamState): void => {
        params = next;
      },
      invalidateResult: (reason: string): void => {
        invalidated.push(reason);
      },
      now: (): string => "2026-01-01T00:00:00.000Z",
    };
    const history = useParamHistory(host);
    expect(history.canUndo.value).toBe(false);
    history.record("user", "修改响度");
    expect(history.canUndo.value).toBe(true);
    params = setValue(params, "loudness.targetLufs", -12);
    expect(history.undo()).toBe(true);
    expect(params["loudness.targetLufs"]?.value).toBe(-16);
    expect(invalidated.length).toBe(1);
    expect(history.canRedo.value).toBe(true);
    expect(history.redo()).toBe(true);
    expect(invalidated.length).toBe(2);
    history.clear();
    expect(history.canUndo.value).toBe(false);
    expect(history.canRedo.value).toBe(false);
    expect(history.undo()).toBe(false);
    expect(history.redo()).toBe(false);
  });

  it("lastSummary 跟随最近一次记录", () => {
    const history = useParamHistory({
      getParams: () => createDefaultState(),
      setParams: vi.fn(),
      invalidateResult: vi.fn(),
    });
    history.record("preset", "应用内置预设");
    expect(history.lastSummary.value).toBe("应用内置预设");
  });
});
