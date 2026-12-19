import { describe, expect, it } from "vitest";
import { computeFingerprint } from "../../src/core/process/chain";

/**
 * 参考实现：BigInt FNV-1a 64-bit。
 *
 * @param channels 声道
 * @returns 16 位十六进制
 */
function referenceFingerprint(channels: readonly Float32Array[]): string {
  const mask = 0xffffffffffffffffn;
  const prime = 0x100000001b3n;
  let hash = 0xcbf29ce484222325n;
  const view = new DataView(new ArrayBuffer(4));
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i += 1) {
      view.setFloat32(0, channel[i] ?? 0, true);
      for (let byteIndex = 0; byteIndex < 4; byteIndex += 1) {
        hash ^= BigInt(view.getUint8(byteIndex));
        hash = (hash * prime) & mask;
      }
    }
  }
  return hash.toString(16).padStart(16, "0");
}

describe("确定性指纹", () => {
  it("32 位实现与 BigInt 参考完全一致", () => {
    const values = [0, -0, 0.5, -0.5, 1, -1, 1e-9, 0.123456789, Number.MIN_VALUE];
    for (let index = 0; index < 200; index += 1) {
      values.push((index % 2 === 0 ? 1 : -1) * (index / 200));
    }
    const channel = Float32Array.from(values);
    expect(computeFingerprint([channel])).toBe(referenceFingerprint([channel]));
    expect(computeFingerprint([channel, channel.slice().reverse()])).toBe(
      referenceFingerprint([channel, channel.slice().reverse()]),
    );
  });
});
