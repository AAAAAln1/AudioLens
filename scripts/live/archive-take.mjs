import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { safe, sha } from "./io.mjs";
import { recomputeT06 } from "./judges/t06.mjs";

const blockSize = 512 * 1024;
const tracks = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
const takeName = /^take-[a-f\d-]{1,64}$/;
const fileName =
  /^(?:session\.json|checksums\.json|(?:events|markers)\.ndjson|state-\d+\.bin|tracks\/(?:raw[1-4]|voice|mix)\/\d{8}\.wav)$/;

// 此函数在隔离页面内运行。只取得只读 File 快照，跨刷新复核时重新打开所有句柄。
async function snapshot(requested) {
  const root = await (await navigator.storage.getDirectory()).getDirectoryHandle("AudioLens-Live");
  const ids = [];
  for await (const key of root.keys()) if (key.startsWith("take-")) ids.push(key);
  if (requested ? !ids.includes(requested) : ids.length !== 1) throw Error("无法唯一定位本次 OPFS 工程");
  const id = requested ?? ids[0];
  if (!/^take-[a-f\d-]{1,64}$/.test(id)) throw Error("非法工程名");
  const files = new Map();
  async function walk(dir, prefix) {
    let count = 0;
    for await (const [name, entry] of dir.entries()) {
      if (!/^[a-z0-9][a-z0-9.-]*$/.test(name)) throw Error("非法 OPFS 路径");
      const key = prefix + name;
      if (entry.kind === "directory" && /^tracks(?:\/(?:raw[1-4]|voice|mix))?$/.test(key)) {
        await walk(entry, key + "/");
      } else if (entry.kind === "file" && !files.has(key)) {
        files.set(key, await entry.getFile());
      } else throw Error(`异常工程条目 ${key}`);
      count++;
    }
    if (!count) throw Error(`空工程目录 ${prefix}`);
  }
  await walk(await root.getDirectoryHandle(id), "");
  return { id, files };
}

async function readBlock({ files }, { name, offset, length }) {
  const data = new Uint8Array(
    await files
      .get(name)
      .slice(offset, offset + length)
      .arrayBuffer(),
  );
  const digest = await crypto.subtle.digest("SHA-256", data);
  let text = "";
  for (let i = 0; i < data.length; i += 8192) text += String.fromCharCode(...data.subarray(i, i + 8192));
  return {
    base64: btoa(text),
    sha256: Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, "0")).join(""),
  };
}

function ordinary(dir) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error(`要求普通目录 ${dir}`);
  return dir;
}

async function copyFile(handle, name, bytes, target) {
  const hash = createHash("sha256");
  const fd = target ? fs.openSync(target, "wx") : undefined;
  try {
    for (let offset = 0; offset < bytes; offset += blockSize) {
      const length = Math.min(bytes - offset, blockSize);
      const chunk = await handle.evaluate(readBlock, { name, offset, length });
      const data = Buffer.from(chunk.base64, "base64");
      if (data.length !== length || sha(data) !== chunk.sha256) throw Error(`分块长度或 SHA-256 错误 ${name}`);
      hash.update(data);
      if (target && fs.writeSync(fd, data) !== length) throw Error(`归档短写 ${name}`);
    }
  } finally {
    if (target) fs.closeSync(fd);
  }
  const sha256 = hash.digest("hex");
  if (target) {
    const saved = createHash("sha256");
    let size = 0;
    for await (const data of fs.createReadStream(target)) {
      size += data.length;
      saved.update(data);
    }
    if (size !== bytes || saved.digest("hex") !== sha256) throw Error(`归档回读不符 ${name}`);
  }
  return { path: name, bytes, sha256 };
}

async function inspect(page, out, requested) {
  const handle = await page.evaluateHandle(snapshot, requested);
  try {
    const { id, entries } = await handle.evaluate(({ id, files }) => ({
      id,
      entries: Array.from(files, ([name, file]) => [name, file.size]),
    }));
    if (typeof id !== "string" || !takeName.test(id) || (requested && requested !== id)) throw Error("工程 ID 错误");
    const names = new Set();
    for (const [name, bytes] of entries) {
      if (typeof name !== "string" || !fileName.test(name) || names.has(name)) throw Error(`非法工程路径 ${name}`);
      if (!Number.isSafeInteger(bytes) || bytes < 0) throw Error(`非法文件长度 ${name}`);
      names.add(name);
    }
    for (const key of ["session.json", "events.ndjson", "markers.ndjson", "checksums.json"])
      if (!names.has(key)) throw Error(`缺失工程文件 ${key}`);
    const dir = out && safe(ordinary(out), id);
    if (dir) fs.mkdirSync(dir);
    const files = [];
    for (const [name, bytes] of entries.sort(([a], [b]) => (a < b ? -1 : 1))) {
      const target = dir && safe(dir, name);
      if (target) fs.mkdirSync(path.dirname(target), { recursive: true });
      files.push(await copyFile(handle, name, bytes, target));
    }
    return { id, files };
  } finally {
    await handle.dispose();
  }
}

export function archiveTake(page, out, requested) {
  return inspect(page, ordinary(out), requested);
}

export async function verifySource(page, archive) {
  const current = await inspect(page);
  if (!isDeepStrictEqual(current, archive)) throw Error("重渲染后 OPFS 工程路径、长度或 SHA-256 变化");
  return true;
}

// 当前网页短录和跨分钟用例每轨一卷。禁止替下载改名或用同名文件覆盖旧证据。
export async function saveExport(download, out, id, tap) {
  const name = download.suggestedFilename();
  if (!takeName.test(id) || !/^[0-5]$/.test(tap) || name !== `${id}-${tracks[tap]}-001.wav`)
    throw Error(`分轨下载名不符 ${name}`);
  const dir = safe(ordinary(out), "exports");
  fs.mkdirSync(dir, { recursive: true });
  const target = safe(ordinary(dir), name);
  fs.copyFileSync(await download.path(), target, fs.constants.COPYFILE_EXCL);
  return target;
}

function references(out) {
  const dir = path.join(out, "first-tap");
  if (!fs.lstatSync(dir, { throwIfNoEntry: false })) return undefined;
  const names = fs.readdirSync(ordinary(dir));
  return Object.fromEntries(
    names.map((name) => {
      if (!/^raw[1-4]\.f32le$/.test(name)) throw Error(`非法第一取点文件 ${name}`);
      return [path.parse(name).name, safe(dir, name)];
    }),
  );
}

export function checkTake(out, id, mask, audio, legacy = false) {
  if (!takeName.test(id)) throw Error("非法工程名");
  const options = { mask, firstTap: references(ordinary(out)), legacy };
  if (audio) {
    options.exportDir = safe(out, "exports");
    options.frames = String(audio[0].frames);
    options.rate = audio[0].rate;
  }
  return recomputeT06(safe(out, id), options);
}
