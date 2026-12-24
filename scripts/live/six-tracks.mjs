import { expect } from "@playwright/test";
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const markers = [613, 997, 1511];

function tone(hz) {
  const rate = 48000,
    size = 2 * rate * 90;
  const data = Buffer.alloc(44 + size);
  data.write("RIFF");
  data.writeUInt32LE(size + 36, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(rate, 24);
  data.writeUInt32LE(rate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(size, 40);
  for (let i = 0; i < size / 2; i++)
    data.writeInt16LE(Math.round(900 * Math.sin((2 * Math.PI * hz * i) / rate)), 44 + 2 * i);
  return { name: `marker-${hz}.wav`, mimeType: "audio/wav", buffer: data };
}
// 三个标记均为整数 Hz，重复一秒的整周期 PCM 不会在段间改变相位。
// 长测用本地大文件避开 HTMLMediaElement.loop 重新寻址时产生的解码空档。
function continuousMarker(file, directory) {
  const seconds = 900,
    bytesPerSecond = 48000 * 2;
  const header = Buffer.from(file.buffer.subarray(0, 44));
  header.writeUInt32LE(seconds * bytesPerSecond + 36, 4);
  header.writeUInt32LE(seconds * bytesPerSecond, 40);
  const pcm = file.buffer.subarray(44, 44 + bytesPerSecond);
  const dest = path.join(directory, file.name);
  const digest = createHash("sha256");
  const fd = fs.openSync(dest, "wx");
  try {
    for (let i = 0; i <= seconds; i++) {
      const chunk = i === 0 ? header : pcm;
      fs.writeFileSync(fd, chunk);
      digest.update(chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { file: file.name, seconds, sha256: digest.digest("hex") };
}

export async function addInputs(page, directory) {
  const channel = page.getByLabel("通道", { exact: true });
  const sources = [];
  for (const [i, hz] of markers.entries()) {
    await expect(channel).toBeEnabled();
    await channel.selectOption(String(i + 1));
    await expect(page.getByTestId("live-source")).toContainText("先选音源");
    await expect(channel).toBeEnabled();
    const file = tone(hz);
    if (directory) sources.push(continuousMarker(file, directory));
    await page.getByTestId("live-file").setInputFiles(directory ? path.join(directory, file.name) : file);
    await expect(page.getByTestId("live-source")).toContainText(file.name);
  }
  await expect(channel).toBeEnabled();
  await channel.selectOption("0");
  await expect(page.getByTestId("live-source")).toContainText("宣传片");
  await expect(channel).toBeEnabled();
  return sources;
}

/** 在浏览器的独立读端解析真实 OPFS 文件，完全不导入应用录音器。 */
export async function inspectFiles(page) {
  const info = await page.evaluate(async (frequencies) => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("AudioLens-Live");
    const ids = [];
    for await (const name of root.keys()) if (name.startsWith("take-")) ids.push(name);
    if (ids.length !== 1) throw Error("录音目录数量错误");
    const dir = await root.getDirectoryHandle(ids[0]);
    const read = async (base, name) => (await base.getFileHandle(name)).getFile();
    const session = JSON.parse(await (await read(dir, "session.json")).text());
    const events = (await (await read(dir, "events.ndjson")).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const audio = await dir.getDirectoryHandle("tracks");
    if (JSON.stringify(events) !== JSON.stringify(session.events)) throw Error("索引与事件日志不一致");
    const sums = JSON.parse(await (await read(dir, "checksums.json")).text());
    // 每段中央一秒做正交投影，避免未知起始相位和边界延迟影响归属判断。
    function amplitude(view, frames, hz, channel) {
      const count = Math.min(session.rate, frames),
        start = Math.floor((frames - count) / 2);
      let x = 0,
        y = 0;
      for (let i = 0; i < count; i++) {
        const sample = view.getFloat32(44 + (start + i) * 8 + channel * 4, true);
        const angle = (2 * Math.PI * hz * i) / session.rate;
        x += sample * Math.cos(angle);
        y += sample * Math.sin(angle);
      }
      return (2 * Math.hypot(x, y)) / count;
    }
    const tracks = [];
    for (const [tap, track] of session.tracks.entries()) {
      if (
        track.tap !== tap ||
        track.frameCount !== session.frames ||
        track.startFrame !== events[0].frame ||
        track.sampleRate !== session.rate ||
        track.journal.length ||
        sums[tap]?.id !== track.id ||
        sums[tap].sha256.length !== track.segments.length
      )
        throw Error("分轨索引错误");
      const d = await audio.getDirectoryHandle(track.id);
      const files = [];
      for await (const name of d.keys()) files.push(name);
      if (files.length !== track.segments.length) throw Error("封段后残留临时片或缺段");
      const segments = [];
      for (const [index, name] of files.sort().entries()) {
        const f = await read(d, name),
          bytes = await f.arrayBuffer(),
          h = new DataView(bytes);
        const sha = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
          b.toString(16).padStart(2, "0"),
        ).join("");
        const n = (bytes.byteLength - 44) / 8,
          s = track.segments[index];
        if (
          name !== `${String(index).padStart(8, "0")}.wav` ||
          s.index !== index ||
          s.bytes !== f.size ||
          sums[tap].sha256[index] !== sha ||
          h.getUint32(0) !== 0x52494646 ||
          h.getUint32(8) !== 0x57415645 ||
          h.getUint32(12) !== 0x666d7420 ||
          h.getUint32(16, true) !== 16 ||
          h.getUint32(28, true) !== session.rate * 8 ||
          h.getUint16(32, true) !== 8 ||
          h.getUint16(34, true) !== 32 ||
          h.getUint32(36) !== 0x64617461 ||
          h.getUint32(4, true) + 8 !== f.size ||
          h.getUint16(20, true) !== 3 ||
          h.getUint16(22, true) !== 2 ||
          h.getUint32(24, true) !== session.rate ||
          h.getUint32(40, true) + 44 !== f.size ||
          n !== s.n ||
          sha !== s.sha256 ||
          s.committed !== true ||
          !Number.isInteger(n)
        )
          throw Error("分段校验失败");
        const levels = frequencies.map((hz) => [amplitude(h, n, hz, 0), amplitude(h, n, hz, 1)]);
        segments.push({ name, n, sha, start: s.frame, offset: s.sessionFrame, levels });
      }
      tracks.push({ id: track.id, segments });
    }
    return { tracks, events, frames: session.frames, status: session.status, rate: session.rate, gaps: session.gaps };
  }, markers);
  expect(info.status).toBe("complete");
  expect([44100, 48000, 96000]).toContain(info.rate);
  expect(info.gaps).toEqual([]);
  expect(info.tracks.map((t) => t.id)).toEqual(["raw1", "raw2", "raw3", "raw4", "voice", "mix"]);
  let last = 0n,
    valid = 0n;
  for (const e of info.events) {
    expect(BigInt(e.frame)).toBeGreaterThanOrEqual(last);
    last = BigInt(e.frame);
    if (e.kind !== "patch") expect(e.channel).toBe(-1);
  }
  const boundaries = info.events.filter((e) => !["patch", "emergency"].includes(e.kind));
  expect(boundaries.map((e) => e.kind)).toEqual(["record", "pause", "record", "stop"]);
  const expected = [],
    limit = BigInt(Math.min(60 * info.rate, Math.floor((256 * 1024 * 1024 - 44) / 8)));
  for (const i of [0, 2]) {
    const begin = BigInt(boundaries[i].frame),
      end = BigInt(boundaries[i + 1].frame);
    // 夹具要求暂停前跨过一次封段，恢复后在首段内停止。
    expect(end - begin).toBeGreaterThan(i === 0 ? limit : 0n);
    expect(end - begin).toBeLessThanOrEqual(i === 0 ? 2n * limit : limit);
    for (let start = begin; start < end; start += limit) {
      const count = end - start < limit ? end - start : limit;
      expected.push({ start: String(start), offset: String(valid), n: Number(count) });
      valid += count;
    }
  }
  expect(expected).toHaveLength(3);
  expect(expected[0].n).toBe(info.rate * 60);
  expect(String(valid)).toBe(info.frames);
  for (const [tap, t] of info.tracks.entries()) {
    expect(t.segments.map(({ start, offset, n }) => ({ start, offset, n }))).toEqual(expected);
    for (const segment of t.segments) {
      for (const [i, levels] of segment.levels.entries()) {
        for (const level of levels) {
          const label = `${t.id}/${segment.name} ${markers[i]} Hz`;
          // 固定源峰值为 900/32768。混音允许限幅，宣传片及人声允许背景频谱。
          if (tap === i + 1) expect(level, label).toBeCloseTo(900 / 32768, 2);
          else if (tap === 5) expect(level, label).toBeGreaterThan(0.008);
          else expect(level, label).toBeLessThan(tap === 0 || tap === 4 ? 0.012 : 0.001);
        }
      }
    }
  }
  return info;
}
