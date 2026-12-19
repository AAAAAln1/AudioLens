/**
 * jsdom Canvas / ResizeObserver / 动画帧模拟。
 *
 * 只实现组件使用的 2D API，用于覆盖真实绘制分支。
 */
import { vi } from "vitest";

/** 计数器。 */
export interface CanvasMockCounters {
  clearRect: number;
  fillRect: number;
  drawImage: number;
  fillText: number;
  stroke: number;
  fill: number;
}

/**
 * 创建 2D 上下文模拟对象。
 *
 * @returns 上下文与计数器
 */
export function createMockContext(): { context: Record<string, unknown>; counters: CanvasMockCounters } {
  const counters: CanvasMockCounters = { clearRect: 0, fillRect: 0, drawImage: 0, fillText: 0, stroke: 0, fill: 0 };
  const context: Record<string, unknown> = {
    font: "",
    fillStyle: "",
    strokeStyle: "",
    lineWidth: 1,
    globalAlpha: 1,
    clearRect: (): void => {
      counters.clearRect += 1;
    },
    fillRect: (): void => {
      counters.fillRect += 1;
    },
    strokeRect: (): void => undefined,
    setTransform: (): void => undefined,
    beginPath: (): void => undefined,
    moveTo: (): void => undefined,
    lineTo: (): void => undefined,
    closePath: (): void => undefined,
    stroke: (): void => {
      counters.stroke += 1;
    },
    fill: (): void => {
      counters.fill += 1;
    },
    arc: (): void => undefined,
    fillText: (): void => {
      counters.fillText += 1;
    },
    setLineDash: (): void => undefined,
    createImageData: (width: number, height: number): ImageData =>
      ({ data: new Uint8ClampedArray(width * height * 4), width, height }) as ImageData,
    putImageData: (): void => undefined,
    drawImage: (): void => {
      counters.drawImage += 1;
    },
  };
  return { context, counters };
}

/**
 * 安装模拟。
 *
 * @returns 计数器与恢复函数
 */
export function installCanvasMock(): { counters: CanvasMockCounters; restore: () => void } {
  const { context, counters } = createMockContext();
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = vi.fn(
    () => context,
  ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientWidth");
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
  Object.defineProperty(HTMLElement.prototype, "clientWidth", {
    configurable: true,
    get: () => 800,
  });
  Object.defineProperty(HTMLElement.prototype, "clientHeight", {
    configurable: true,
    get: () => 240,
  });

  const originalRect = HTMLElement.prototype.getBoundingClientRect;
  HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect(): DOMRect {
    return {
      x: 0,
      y: 0,
      left: 0,
      top: 0,
      right: 800,
      bottom: 240,
      width: 800,
      height: 240,
      toJSON: () => ({}),
    } as DOMRect;
  };

  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = ((callback: FrameRequestCallback): number =>
    setTimeout(() => callback(0), 0) as unknown as number) as typeof globalThis.requestAnimationFrame;
  globalThis.cancelAnimationFrame = ((handle: number): void => {
    clearTimeout(handle as unknown as ReturnType<typeof setTimeout>);
  }) as typeof globalThis.cancelAnimationFrame;

  const originalResizeObserver = globalThis.ResizeObserver;
  class ResizeObserverMock {
    /**
     * 监听。
     */
    observe(): void {}
    /**
     * 取消监听。
     */
    unobserve(): void {}
    /**
     * 断开。
     */
    disconnect(): void {}
  }
  globalThis.ResizeObserver = ResizeObserverMock as unknown as typeof ResizeObserver;

  return {
    counters,
    restore: () => {
      HTMLCanvasElement.prototype.getContext = originalGetContext;
      if (originalClientWidth) {
        Object.defineProperty(HTMLElement.prototype, "clientWidth", originalClientWidth);
      }
      if (originalClientHeight) {
        Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
      }
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      globalThis.requestAnimationFrame = originalRaf;
      globalThis.cancelAnimationFrame = originalCancel;
      globalThis.ResizeObserver = originalResizeObserver;
    },
  };
}

/**
 * 等待条件成立。
 *
 * @param predicate 条件
 * @param timeoutMs 超时
 * @returns 完成 Promise
 */
export async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitFor 超时");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
