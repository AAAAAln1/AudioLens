import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { AudioSource, AudioSourceMeta } from "../../src/core/audio/AudioSource";
import { decodeWavFrames, encodeWav, frameBytesOf, probeWavHeader } from "../../src/core/audio/wav";

export function invalid(message: string): never {
  throw Object.assign(new Error(message), { code: "INVALID_PARAM" });
}

function readAt(fd: number, position: number, length: number) {
  // Studio 的 PCM24 DataView 使用绝对下标，小尾块也必须从字节 0 开始。
  const buffer = Buffer.allocUnsafeSlow(length);
  for (let offset = 0; offset < length; ) {
    const size = fs.readSync(fd, buffer, offset, length - offset, position + offset);
    if (!size) invalid("输入 WAV 读取中断，请检查文件完整性");
    offset += size;
  }
  return buffer;
}

function readHeader(fd: number, size: number) {
  const limit = Math.min(size, 4 * 1024 * 1024);
  for (let length = Math.min(limit, 65536); ; length = Math.min(limit, length * 2)) {
    const bytes = readAt(fd, 0, length);
    const { error, header } = probeWavHeader(bytes, { complete: length === size });
    if (error) invalid(`无法解码 WAV，${error.message}`);
    if (header) {
      const end = header.dataOffset + header.dataLength;
      const riffEnd = bytes.readUInt32LE(4) + 8;
      if (!header.dataLength || header.dataLength % frameBytesOf(header) || end > riffEnd || riffEnd > size) {
        invalid("WAV 数据为空、帧不完整或文件已截断");
      }
      if (![44100, 48000, 96000].includes(header.sampleRate)) {
        throw Object.assign(new Error(`不支持采样率 ${header.sampleRate} Hz`), { code: "UNSUPPORTED" });
      }
      return header;
    }
    if (length === limit) invalid("WAV 头不完整或超过 4 MiB");
  }
}

/** 持有同一只读句柄，允许测量、规划和最终渲染多次定位到任意帧。 */
export function openSource(input: string): AudioSource {
  const fd = fs.openSync(input, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) invalid("输入必须是普通 WAV 文件");
    const header = readHeader(fd, stat.size);
    const stride = frameBytesOf(header);
    const totalSamples = header.dataLength / stride;
    return {
      meta: { channels: header.channels, sampleRate: header.sampleRate, totalSamples, name: path.basename(input) },
      async read(start, count) {
        const frames = Math.max(0, Math.min(count, totalSamples - start));
        const bytes = readAt(fd, header.dataOffset + start * stride, frames * stride);
        const local = { ...header, dataOffset: 0, dataLength: bytes.length, availableDataBytes: bytes.length };
        const chunk = decodeWavFrames(bytes, local, 0, frames);
        if (header.audioFormat === 3 && chunk.some((channel) => !channel.every(Number.isFinite))) {
          invalid(`输入 WAV 含非有限采样，起始帧 ${start}`);
        }
        return chunk;
      },
      dispose: () => fs.closeSync(fd),
    };
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

function conflict(): never {
  throw Object.assign(new Error("目标文件已存在或路径重复，请选择新文件名"), { code: "EEXIST" });
}

class StagedFile {
  readonly temp: string;
  private fd: number | undefined;
  published = false;

  constructor(readonly target: string) {
    if (fs.lstatSync(target, { throwIfNoEntry: false })) conflict();
    this.temp = path.join(path.dirname(target), `.offline-render-${randomUUID()}.tmp`);
    this.fd = fs.openSync(this.temp, "wx", 0o600);
  }

  write(bytes: Uint8Array) {
    if (this.fd === undefined) throw new Error("输出已关闭");
    for (let offset = 0; offset < bytes.length; ) {
      const size = fs.writeSync(this.fd, bytes, offset, bytes.length - offset);
      if (!size) throw new Error("写入停滞，请检查磁盘空间");
      offset += size;
    }
  }

  close() {
    if (this.fd !== undefined) {
      const fd = this.fd;
      this.fd = undefined;
      fs.closeSync(fd);
    }
  }

  rollback() {
    if (!this.published) return;
    // 只回收仍指向本次临时文件的目标，保留别人替换的文件。
    const target = fs.lstatSync(this.target, { bigint: true, throwIfNoEntry: false });
    const temp = fs.lstatSync(this.temp, { bigint: true });
    if (target && target.dev === temp.dev && target.ino === temp.ino) fs.unlinkSync(this.target);
  }
}

export class OutputTransaction {
  private files: StagedFile[] = [];
  private committed = false;

  create(file: string) {
    const target = path.resolve(file);
    if (process.platform === "win32" && (path.parse(target).root.startsWith("\\\\") || target.slice(2).includes(":"))) {
      invalid("请使用本地普通文件路径，禁止设备路径或备用数据流");
    }
    if (this.files.some((item) => item.target === target)) conflict();
    const staged = new StagedFile(target);
    this.files.push(staged);
    return staged;
  }

  commit() {
    for (const file of this.files) file.close();
    // 硬链接创建在文件系统内独占完成，渲染期间出现同名文件也不会被替换。
    for (const file of this.files) {
      fs.linkSync(file.temp, file.target);
      file.published = true;
    }
    this.committed = true;
  }

  dispose() {
    const failures: unknown[] = [];
    for (const file of this.files) {
      try {
        file.close();
        if (!this.committed) file.rollback();
        fs.unlinkSync(file.temp);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, "清理离线任务文件失败，请检查目录权限");
  }
}

/** 按整帧计算 RIFF 容量，奇数字节的 24 位单声道需额外补齐一字节。 */
export function wavWriter(
  transaction: OutputTransaction,
  output: string,
  meta: AudioSourceMeta,
  bitDepth: 16 | 24 | 32,
  maxRiffSize = 0xffffffff,
) {
  const { channels, sampleRate, totalSamples } = meta;
  const options = { sampleRate, bitDepth, dither: bitDepth === 16 ? ("tpdf" as const) : ("none" as const) };
  const stride = channels * (bitDepth / 8);
  const capacity = Math.floor((maxRiffSize - 37) / stride);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || maxRiffSize > 0xffffffff) invalid("WAV 分卷容量无效");
  const parts: { file: string; frames: number }[] = [];
  let outputFrames = 0;
  let outputChunks = 0;
  let remaining = 0;
  function nextPart() {
    const name = parts.length ? `${output}.part${String(parts.length + 1).padStart(3, "0")}.wav` : output;
    const file = transaction.create(name);
    remaining = Math.min(totalSamples - outputFrames, capacity);
    parts.push({ file: path.basename(name), frames: remaining });
    const bytes = remaining * stride;
    const header = Buffer.from(
      encodeWav(
        Array.from({ length: channels }, () => new Float32Array(0)),
        options,
      ),
    );
    header.writeUInt32LE(36 + bytes + (bytes % 2), 4);
    header.writeUInt32LE(bytes, 40);
    file.write(header);
    return file;
  }
  let file = nextPart();
  return {
    push(chunk: Float32Array[]) {
      const frames = chunk[0]?.length ?? 0;
      if (
        chunk.length !== channels ||
        outputFrames + frames > totalSamples ||
        chunk.some((c) => c.length !== frames || !c.every(Number.isFinite))
      )
        throw new Error("Studio 输出帧无效");
      outputChunks++;
      for (let start = 0; start < frames; ) {
        if (!remaining) file = nextPart();
        const count = Math.min(remaining, frames - start);
        const block = chunk.map((channel) => channel.subarray(start, start + count));
        file.write(encodeWav(block, options).subarray(44));
        remaining -= count;
        outputFrames += count;
        start += count;
        if (!remaining) {
          if ((parts.at(-1)!.frames * stride) % 2) file.write(Buffer.alloc(1));
          file.close();
        }
      }
    },
    finish() {
      if (outputFrames !== totalSamples) throw new Error(`Studio 输出帧数不完整，收到 ${outputFrames}/${totalSamples}`);
      const index = parts.length > 1 ? `${output}.index.json` : null;
      if (index)
        transaction.create(index).write(Buffer.from(JSON.stringify({ sampleRate, bitDepth, channels, parts }) + "\n"));
      return { outputFrames, outputChunks, index };
    },
  };
}
