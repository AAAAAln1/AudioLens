import { afterEach, describe, expect, it, vi } from "vitest";
import { loadSampleAsset, prefetchSampleAsset } from "../../src/app/sample-loader";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("样片加载与预热", () => {
  it("预热先发起请求，点击时复用同一响应不重复下载", async () => {
    const fetchMock = vi.fn(
      async () => new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { "Content-Type": "video/mp4" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    prefetchSampleAsset("samples/a.mp4");
    prefetchSampleAsset("samples/a.mp4");
    const file = await loadSampleAsset("samples/a.mp4", "A.mp4");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith("samples/a.mp4");
    expect(file.name).toBe("A.mp4");
    expect(file.type).toBe("video/mp4");
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]));
  });

  it("预热失败时静默清理，点击时重新请求并报错或成功", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(new Response(new Uint8Array([9]), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    prefetchSampleAsset("samples/b.mp4");
    // 等待预热失败的清理完成。
    await new Promise((resolve) => setTimeout(resolve, 0));
    const file = await loadSampleAsset("samples/b.mp4", "B.mp4");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(new Uint8Array(await file.arrayBuffer())).toEqual(new Uint8Array([9]));
  });

  it("未预热直接加载失败时报样片加载错误", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 404 })),
    );
    await expect(loadSampleAsset("samples/c.mp4", "C.mp4")).rejects.toMatchObject({
      code: "DECODE_FAILED",
      message: "样片加载失败：404",
    });
  });
});
