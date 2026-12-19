/**
 * Blob 字节读取：arrayBuffer 快路径与 FileReader 回退。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { canReadBlob, readBlobBytes } from "../../src/core/audio/blob-bytes";

/** 保存原始 arrayBuffer 描述符。 */
const original = Object.getOwnPropertyDescriptor(Blob.prototype, "arrayBuffer");

/**
 * 移除 Blob.arrayBuffer，模拟旧环境。
 */
function removeArrayBuffer(): void {
  Object.defineProperty(Blob.prototype, "arrayBuffer", { value: undefined, configurable: true });
}

afterEach(() => {
  if (original) {
    Object.defineProperty(Blob.prototype, "arrayBuffer", original);
  } else {
    Object.defineProperty(Blob.prototype, "arrayBuffer", { value: undefined, configurable: true });
  }
  vi.unstubAllGlobals();
});

describe("canReadBlob", () => {
  it("存在 Blob.arrayBuffer 时为 true", () => {
    expect(canReadBlob()).toBe(true);
  });

  it("缺少 arrayBuffer 时按 FileReader 可用性判断", () => {
    removeArrayBuffer();
    vi.stubGlobal("FileReader", class {});
    expect(canReadBlob()).toBe(true);
    vi.stubGlobal("FileReader", undefined);
    expect(canReadBlob()).toBe(false);
  });
});

describe("readBlobBytes", () => {
  it("优先使用 arrayBuffer", async () => {
    const bytes = await readBlobBytes(new Blob([new Uint8Array([1, 2, 3])]));
    expect(Array.from(bytes)).toEqual([1, 2, 3]);
  });

  it("FileReader 读取成功时返回字节", async () => {
    removeArrayBuffer();
    vi.stubGlobal(
      "FileReader",
      class {
        result: ArrayBuffer | null = null;
        error: Error | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsArrayBuffer(): void {
          const buffer = new Uint8Array([7, 8, 9]).buffer;
          this.result = buffer;
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    const bytes = await readBlobBytes(new Blob([]));
    expect(Array.from(bytes)).toEqual([7, 8, 9]);
  });

  it("FileReader 结果不是 ArrayBuffer 时拒绝", async () => {
    removeArrayBuffer();
    vi.stubGlobal(
      "FileReader",
      class {
        result: string | null = "x";
        error: Error | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsArrayBuffer(): void {
          queueMicrotask(() => this.onload?.());
        }
      },
    );
    await expect(readBlobBytes(new Blob([]))).rejects.toThrow();
  });

  it("无 FileReader 且无 arrayBuffer 时拒绝", async () => {
    removeArrayBuffer();
    vi.stubGlobal("FileReader", undefined);
    await expect(readBlobBytes(new Blob([]))).rejects.toThrow();
  });
});
