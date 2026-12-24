import { expect, it } from "vitest";
import { validateGraph } from "../../../src/core/live/protocol";

const node = (id: string, endpoint?: string) => ({ id, channels: 2 as const, latencyFrames: 10, bytes: 32, endpoint });

it("F01 图边界拒绝空图、重复节点、未知边、重复边和超限预算", () => {
  expect(() => validateGraph({ nodes: [], edges: [], budgetBytes: 0 })).toThrow("INVALID_PARAM");
  expect(() => validateGraph({ nodes: [node("a"), node("a")], edges: [], budgetBytes: 64 })).toThrow("INVALID_PARAM");
  expect(() => validateGraph({ nodes: [node("a")], edges: [["a", "b"]], budgetBytes: 32 })).toThrow("INVALID_PARAM");
  expect(() =>
    validateGraph({
      nodes: [node("a"), node("b")],
      edges: [
        ["a", "b"],
        ["a", "b"],
      ],
      budgetBytes: 64,
    }),
  ).toThrow("INVALID_PARAM");
  expect(() => validateGraph({ nodes: [node("a")], edges: [], budgetBytes: 31 })).toThrow("OVERLOAD");
});

it("F01 图边界拒绝重复端点和闭环，正确计算深度与补偿", () => {
  expect(() => validateGraph({ nodes: [node("a", "same"), node("b", "same")], edges: [], budgetBytes: 64 })).toThrow(
    "DEVICE_BUSY",
  );
  expect(() =>
    validateGraph({
      nodes: [node("a"), node("b")],
      edges: [
        ["a", "b"],
        ["b", "a"],
      ],
      budgetBytes: 64,
    }),
  ).toThrow("ROUTE_CYCLE");
  const graph = validateGraph({
    nodes: [node("source"), { ...node("bus"), latencyFrames: 20 }, { ...node("out"), latencyFrames: 5 }],
    edges: [
      ["source", "bus"],
      ["bus", "out"],
    ],
    budgetBytes: 96,
  });
  expect(graph.bytes).toBe(96);
  expect(graph.depth.get("out")).toBe(35);
  expect(graph.compensation).toEqual([0, 0]);
});

it("F01 图边界拒绝非法声道、负延迟、非安全预算和过深整数", () => {
  expect(() => validateGraph({ nodes: [{ ...node("a"), channels: 3 }], edges: [], budgetBytes: 32 })).toThrow(
    "INVALID_PARAM",
  );
  expect(() => validateGraph({ nodes: [{ ...node("a"), latencyFrames: -1 }], edges: [], budgetBytes: 32 })).toThrow(
    "INVALID_PARAM",
  );
  expect(() => validateGraph({ nodes: [node("a")], edges: [], budgetBytes: Number.MAX_SAFE_INTEGER + 1 })).toThrow(
    "INVALID_PARAM",
  );
  expect(() =>
    validateGraph({ nodes: [{ ...node("a"), latencyFrames: Number.MAX_SAFE_INTEGER }], edges: [], budgetBytes: 32 }),
  ).not.toThrow();
  expect(() => validateGraph({ nodes: [node("a"), node("b")], edges: [["a", "b"]], budgetBytes: 64 })).not.toThrow();
});
