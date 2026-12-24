import { createHash } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, readSync, readdirSync } from "node:fs";
import { EvidenceError } from "./errors.mjs";

export function check(ok, path, message) {
  if (!ok) throw new EvidenceError("INVALID_EVIDENCE", message, path);
}

// 目录及叶文件均不跟随工程内的符号链接或联接点。
export function inventory(dir, names) {
  check(lstatSync(dir).isDirectory(), dir, "要求普通目录");
  const actual = new Set(readdirSync(dir));
  for (const name of names) check(actual.delete(name), dir, `文件缺失或重复 ${name}`);
  check(!actual.size, dir, `未索引文件 ${actual.values().next().value}`);
}

function readFile(path, visit) {
  const before = lstatSync(path, { bigint: true });
  check(before.isFile(), path, "要求普通文件");
  const fd = openSync(path, "r");
  try {
    const size = Number(before.size);
    check(Number.isSafeInteger(size), path, "文件长度越界");
    const result = visit(size, (buffer) => {
      let offset = 0;
      while (offset < buffer.length) {
        const n = readSync(fd, buffer, offset, buffer.length - offset, null);
        check(n > 0, path, "文件意外截断");
        offset += n;
      }
    });
    const after = fstatSync(fd, { bigint: true });
    for (const key of ["dev", "ino", "size", "mtimeNs", "ctimeNs"])
      check(before[key] === after[key], path, "复核期间文件变化");
    return result;
  } finally {
    closeSync(fd);
  }
}

export function metadata(path, limit = 128 * 1024 * 1024) {
  return readFile(path, (size, read) => {
    check(size <= limit, path, "元数据过大");
    const data = Buffer.allocUnsafe(size);
    read(data);
    return data;
  });
}

// W v2 只生成 44 字节小端立体声 float32 头，长度取自文件系统。
function header(h, rate, bytes, path) {
  check(h.toString("latin1", 0, 4) === "RIFF" && h.readUInt32LE(4) === bytes - 8, path, "RIFF 标记或长度错误");
  check(h.toString("latin1", 8, 16) === "WAVEfmt " && h.readUInt32LE(16) === 16, path, "WAVE fmt 错误");
  check(h.readUInt16LE(20) === 3 && h.readUInt16LE(22) === 2, path, "编码或声道错误");
  check(h.readUInt32LE(24) === rate && h.readUInt32LE(28) === rate * 8, path, "采样率或字节率错误");
  check(h.readUInt16LE(32) === 8 && h.readUInt16LE(34) === 32, path, "块对齐或位深错误");
  check(h.toString("latin1", 36, 40) === "data" && h.readUInt32LE(40) === bytes - 44, path, "data 标记或长度错误");
}

/** 按帧对齐读取。整文件摘要含头，跨段轨道摘要只累计交错 PCM。 */
export function scan(path, rate, frames, trackHash, scratch, raw = false) {
  return readFile(path, (bytes, read) => {
    const payload = bytes - (raw ? 0 : 44);
    check(payload > 0 && payload % 8 === 0 && BigInt(payload / 8) === frames, path, "实际长度与期望帧数不符");
    const hash = createHash("sha256");
    if (!raw) {
      const h = scratch.subarray(0, 44);
      read(h);
      header(h, rate, bytes, path);
      hash.update(h);
    }
    for (let pos = 0; pos < payload; pos += scratch.length) {
      const block = scratch.subarray(0, Math.min(payload - pos, scratch.length));
      read(block);
      for (let i = 0; i < block.length; i += 4) {
        if (!Number.isFinite(block.readFloatLE(i))) check(false, path, `非有限 PCM，样本 ${(pos + i) / 4}`);
      }
      hash.update(block);
      trackHash.update(block);
    }
    return { bytes, n: payload / 8, sha256: hash.digest("hex") };
  });
}
