/**
 * 读取 Blob 字节：优先 `Blob.arrayBuffer()`，缺失时回退 FileReader。
 *
 * 浏览器 Chrome/Edge 90+ 均提供 `arrayBuffer`；FileReader 回退保证 jsdom
 * 与旧环境同样可读，不改变任何音频语义。
 */

/**
 * 判断环境是否可读取 Blob 字节。
 *
 * @returns 是否可读
 */
export function canReadBlob(): boolean {
  if (typeof Blob === "undefined") {
    return false;
  }
  const prototype = Blob.prototype as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof prototype.arrayBuffer === "function") {
    return true;
  }
  return typeof FileReader !== "undefined";
}

/**
 * 读取 Blob 字节。
 *
 * @param blob Blob
 * @returns 字节
 * @throws Error 读取失败
 */
export async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  const prototype = Blob.prototype as Blob & { arrayBuffer?: () => Promise<ArrayBuffer> };
  if (typeof prototype.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  if (typeof FileReader === "undefined") {
    throw new Error("当前环境无法读取二进制数据");
  }
  return new Promise<Uint8Array>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = reader.result;
      if (result instanceof ArrayBuffer) {
        resolve(new Uint8Array(result));
        return;
      }
      reject(new Error("读取结果不是 ArrayBuffer"));
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取失败"));
    reader.readAsArrayBuffer(blob);
  });
}
