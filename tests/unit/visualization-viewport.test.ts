/**
 * 可视化视口：缩放、适配、滚动与跟随播放头。
 */
import { describe, expect, it } from "vitest";
import { createViewportOps, type ViewportInput } from "../../src/app/visualization-viewport";
import {
  computeVisibleRange,
  createVisualizationState,
  MAX_ZOOM,
  MIN_ZOOM,
  type VisualizationState,
} from "../../src/core/visual/types";

/**
 * 构造视口依赖。
 *
 * @param overrides 覆盖依赖
 * @returns 视口操作与状态
 */
function harness(overrides: Partial<ViewportInput> = {}): {
  ops: ReturnType<typeof createViewportOps>;
  patches: Partial<VisualizationState>[];
  state: () => VisualizationState;
} {
  let state = createVisualizationState(1000);
  const patches: Partial<VisualizationState>[] = [];
  const input: ViewportInput = {
    getState: () => state,
    patchState: (patch) => {
      patches.push(patch);
      state = { ...state, ...patch };
    },
    getViewportWidth: () => 500,
    getTotalSamples: () => 1000,
    getVisibleRange: () => computeVisibleRange(1000, state.zoom, state.scrollPx, 500),
    isFollowing: () => true,
    isPlaying: () => true,
    ...overrides,
  };
  return { ops: createViewportOps(input), patches, state: () => state };
}

describe("可视化视口", () => {
  it("fit 重置为最小缩放与零滚动", () => {
    const test = harness();
    test.ops.zoom(4);
    expect(test.state().zoom).toBe(4);
    test.ops.fit();
    expect(test.state().zoom).toBe(MIN_ZOOM);
    expect(test.state().scrollPx).toBe(0);
  });

  it("zoom 以锚点为中心并限制在 1–64", () => {
    const test = harness();
    test.ops.zoom(4, 0.5);
    expect(test.state().zoom).toBe(4);
    expect(test.state().scrollPx).toBe(750);
    test.ops.zoom(1000, 0.5);
    expect(test.state().zoom).toBe(MAX_ZOOM);
    test.ops.zoom(0.0001, 0.5);
    expect(test.state().zoom).toBe(MIN_ZOOM);
    expect(test.state().scrollPx).toBe(0);
  });

  it("scrollBy 限制在 0 与最大滚动之间", () => {
    const test = harness();
    test.ops.zoom(4);
    test.ops.scrollBy(10_000);
    expect(test.state().scrollPx).toBe(1500);
    test.ops.scrollBy(-10_000);
    expect(test.state().scrollPx).toBe(0);
  });

  it("跟随播放头：未播放、未跟随、空音频或已在视口内时不滚动", () => {
    const notPlaying = harness({ isPlaying: () => false });
    notPlaying.ops.ensurePlayheadVisible(900);
    expect(notPlaying.patches).toHaveLength(0);
    const notFollowing = harness({ isFollowing: () => false });
    notFollowing.ops.ensurePlayheadVisible(900);
    expect(notFollowing.patches).toHaveLength(0);
    const empty = harness({ getTotalSamples: () => 0, getVisibleRange: () => ({ startSample: 0, endSample: 0 }) });
    empty.ops.ensurePlayheadVisible(0);
    expect(empty.patches).toHaveLength(0);
    const inside = harness();
    inside.ops.ensurePlayheadVisible(500);
    expect(inside.patches).toHaveLength(0);
  });

  it("跟随播放头：视口外时居中并限制滚动", () => {
    const test = harness();
    test.ops.zoom(4);
    test.ops.ensurePlayheadVisible(900);
    expect(test.state().scrollPx).toBe(1500);
    test.ops.ensurePlayheadVisible(50);
    expect(test.state().scrollPx).toBe(0);
  });
});
