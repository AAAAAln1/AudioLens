import { afterAll, beforeAll, vi } from "vitest";

// Node 22 没有 Web Locks。只在单测中按同一键串行调度临界区，浏览器沿用原生实现。
export function usePreferenceLocks() {
  const queue = new Map<string, Promise<unknown>>();
  beforeAll(() =>
    vi.stubGlobal("navigator", {
      locks: {
        request(key: string, options: LockOptions, apply: () => unknown) {
          if (options.mode !== "exclusive") throw new Error("写入偏好必须使用独占锁");
          const result = (queue.get(key) ?? Promise.resolve()).then(apply);
          queue.set(
            key,
            result.catch(() => undefined),
          );
          return result;
        },
      },
    }),
  );
  afterAll(() => vi.unstubAllGlobals());
}
