import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { LiveKernel } from "../../../src/core/live/kernel";

const wasm = new WebAssembly.Module(readFileSync("src/workers/live/audiolens_live.wasm"));
const sinc = (x: number) => (x === 0 ? 1 : Math.sin(x * Math.PI) / (x * Math.PI));

// 独立参考采用 96 点 Lanczos 插值，逐相位检查整段和首尾边缘。
function measureDbTP(x: Float32Array) {
  let peak = 0;
  for (let phase = 0; phase < 8; phase++) {
    const kernel = Float64Array.from({ length: 96 }, (_, k) => {
      const distance = k - 47 - phase / 8;
      return sinc(distance) * sinc(distance / 48);
    });
    const sum = kernel.reduce((a, b) => a + b, 0);
    for (let i = -48; i <= x.length + 47; i++) {
      let v = 0;
      for (let k = Math.max(0, 47 - i); k < Math.min(96, x.length + 47 - i); k++) v += x[i + k - 47]! * kernel[k]!;
      peak = Math.max(peak, Math.abs(v / sum));
    }
  }
  return 20 * Math.log10(peak);
}

for (const rate of [44100, 48000, 96000]) {
  it(`${rate} Hz 采样间过载时保护双声道，左右保持比例，干轨不受影响`, () => {
    const k = new LiveKernel(wasm, rate);
    const input = Float32Array.from({ length: 6144 }, (_, i) => {
      const edge = Math.min(1, i / 128, (6016 - i) / 128);
      return Math.max(0, edge) * 1.2 * Math.sin((i + 0.5) * Math.PI * 0.5);
    });
    const out = new Float32Array(input.length);
    const blocks = [1, 64, 137, 255, 480, 513, 2048];
    for (let start = 0, index = 0; start < input.length; index++) {
      const n = Math.min(input.length - start, blocks[index % blocks.length]!);
      k.planes[0]!.set(input.subarray(start, start + n));
      for (let i = 0; i < n; i++) k.planes[1]![i] = -0.5 * input[start + i]!;
      expect(k.run(n)).toBe(1);
      for (let i = 0; i < n; i++) {
        if (k.planes[2]![i] !== input[start + i] || k.planes[5]![i] !== -0.5 * k.planes[4]![i]!)
          throw Error(`声道比例或干轨改变 ${start + i}`);
      }
      out.set(k.planes[4]!.subarray(0, n), start);
      start += n;
    }
    expect(Math.max(...input)).toBeLessThan(10 ** (-1 / 20));
    const before = measureDbTP(input),
      after = measureDbTP(out);
    expect(before).toBeGreaterThan(1.5);
    expect(after).toBeGreaterThan(-1.3);
    expect(after).toBeLessThanOrEqual(-0.9);
  });
}
