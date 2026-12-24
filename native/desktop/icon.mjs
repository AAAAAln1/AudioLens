import { mkdirSync, writeFileSync } from "node:fs";

// 透明底的声波镜头。ICO 使用自底向上的 BGRA 位图和单色蒙版。
const sizes = [16, 32, 48, 64, 128];
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
const images = sizes.map((n, index) => {
  const stride = Math.ceil(n / 32) * 4;
  const end = 40 + n * n * 4;
  const image = Buffer.alloc(end + stride * n);
  [40, n, 2 * n, 0x200001, 0, end - 40].forEach((v, i) => image.writeUInt32LE(v, i * 4));
  const pos = 6 + index * 16;
  header[pos] = header[pos + 1] = n;
  header.writeUInt32LE(0x200001, pos + 4);
  header.writeUInt32LE(image.length, pos + 8);
  header.writeUInt32LE(offset, pos + 12);
  offset += image.length;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      const x = (i + 0.5) / n - 0.5;
      const y = (j + 0.5) / n - 0.5;
      const r = Math.hypot(x, y);
      if (r > 0.49) {
        image[end + j * stride + (i >> 3)] |= 128 >> i % 8;
        continue;
      }
      const bar = [0.1, 0.21, 0.3, 0.16, 0.08].some((h, k) => Math.abs(x - (k - 2) * 0.125) < 0.046 && Math.abs(y) < h);
      image.writeUInt32LE(bar ? 0xffffbc74 : r > 0.4 ? 0xff64e4d1 : 0xff171b39, 40 + (j * n + i) * 4);
    }
  }
  return image;
});
mkdirSync(new URL("icons/", import.meta.url), { recursive: true });
writeFileSync(new URL("icons/app.ico", import.meta.url), Buffer.concat([header, ...images]));
