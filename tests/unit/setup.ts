/**
 * 单元测试全局环境：jsdom 下为 Canvas 提供最小 2D 上下文实现。
 *
 * 只替换 getContext，不修改元素尺寸或布局，避免影响依赖真实尺寸断言的测试。
 */
import { vi } from "vitest";
import { createMockContext } from "./ui/canvas-mock";

if (typeof HTMLCanvasElement !== "undefined") {
  const { context } = createMockContext();
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => context,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
}
