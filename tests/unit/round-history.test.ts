import { expect, it, vi } from "vitest";
import { createDefaultState, setValue } from "../../src/core/params/store";
import { useParamHistory } from "../../src/app/useParamHistory";
import { classifyChange } from "../../src/app/result-identity";
it("撤销和重做配对保留数组、来源、理由和新分支", () => {
  let params = createDefaultState();
  const h = useParamHistory({
    getParams: () => params,
    setParams: (p) => {
      params = p;
    },
    invalidateResult: vi.fn(),
  });
  const before = params;
  h.record("user", "次数");
  params = setValue(params, "eq.iterations", 3);
  const middle = params;
  h.record("user", "曲线");
  params = setValue(params, "eq.target", Array(17).fill(0), "model", "曲线试验");
  const after = params;
  expect(h.undo()).toBe(true);
  expect(params).toEqual(middle);
  expect(h.undo()).toBe(true);
  expect(params).toEqual(before);
  expect(h.redo()).toBe(true);
  expect(params).toEqual(middle);
  expect(h.redo()).toBe(true);
  expect(params).toEqual(after);
  expect(params["eq.target"]?.value).not.toBe(after["eq.target"]?.value);
  h.undo();
  h.record("user", "分支");
  expect(h.redo()).toBe(false);
});
it("失败不消费游标，容量五十", () => {
  let params = createDefaultState(),
    fail = true;
  const h = useParamHistory({
    getParams: () => params,
    setParams: (p) => {
      if (fail) throw Error("rollback");
      params = p;
    },
    invalidateResult: vi.fn(),
  });
  for (let i = 0; i < 51; i++) h.record("user", String(i));
  expect(() => h.undo()).toThrow();
  fail = false;
  for (let i = 0; i < 50; i++) expect(h.undo()).toBe(true);
  expect(h.undo()).toBe(false);
  expect(h.redo()).toBe(true);
  h.clear();
  expect(h.redo()).toBe(false);
});
it("区分输出格式、来源与声音变化", () => {
  const p = createDefaultState();
  expect(classifyChange(p, setValue(p, "eq.iterations", 3)).render).toBe(true);
  expect(classifyChange(p, setValue(p, "eq.iterations", 2))).toEqual({ render: false, format: false, changed: true });
  expect(classifyChange(p, { ...p, "output.bitDepth": { value: 16, source: "user", reason: null } })).toEqual({
    render: false,
    format: true,
    changed: true,
  });
});
