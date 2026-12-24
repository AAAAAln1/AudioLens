import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { archiveTake, saveExport, verifySource } from "../../scripts/live/archive-take.mjs";
import { replayDelta } from "../../scripts/live/recheck-take.mjs";
import { sha } from "../../scripts/live/io.mjs";

function fixture(t) {
  const out = mkdtempSync(join(tmpdir(), "al-archive-"));
  t.after(() => rmSync(out, { force: true, recursive: true }));
  const bytes = new Uint8Array(1024 * 1024 + 7).fill(17);
  const files = new Map([
    ["session.json", new Blob(["{}"])],
    ["events.ndjson", new Blob(["{}\n"])],
    ["checksums.json", new Blob(["[]"])],
    ["markers.ndjson", new Blob([])],
    ["tracks/raw1/00000000.wav", new Blob([bytes])],
  ]);
  const handle = {
    evaluate: async (fn, options) => fn({ id: "take-a1", files }, options),
    dispose: t.mock.fn(),
  };
  const page = { evaluateHandle: async () => handle };
  return { out, files, page, handle, bytes };
}

test("分块归档回读，空标记文件也必须保留，复核可发现重渲染后的变化", async (t) => {
  const { page, out, files, bytes, handle } = fixture(t);
  const archive = await archiveTake(page, out);
  assert.equal(archive.files.length, 5);
  assert.equal(archive.files.at(-1).sha256, sha(bytes));
  assert.equal(readFileSync(join(out, archive.id, "markers.ndjson")).length, 0);
  assert.equal(await verifySource(page, archive), true);
  await assert.rejects(archiveTake(page, out), /EEXIST/);
  files.set("session.json", new Blob(["[]"]));
  await assert.rejects(verifySource(page, archive), /变化/);
  files.set("../danger", new Blob());
  await assert.rejects(verifySource(page, archive), /非法工程路径/);
  assert.equal(handle.dispose.mock.callCount(), 5);
});

test("分轨下载禁止替换名字、重复覆盖及路径跳转", async (t) => {
  const { out } = fixture(t);
  const path = join(out, "download");
  writeFileSync(path, "wave");
  const save = (name) => saveExport({ path: async () => path, suggestedFilename: () => name }, out, "take-a1", "0");
  for (const name of ["../take-a1-raw1-001.wav", "take-a1-mix-001.wav", "take-a1-raw1-002.wav"]) {
    await assert.rejects(save(name), /下载名不符/);
  }
  assert.equal(readFileSync(await save("take-a1-raw1-001.wav"), "utf8"), "wave");
  await assert.rejects(save("take-a1-raw1-001.wav"), /EEXIST/);
});

test("重放复算跨块检测右声道差异，拒绝源文件别名、格式变化、截断和非有限值", (t) => {
  const { out } = fixture(t);
  const a = join(out, "a.wav"),
    b = join(out, "b.wav");
  const frames = 32769;
  const bytes = Buffer.alloc(frames * 8 + 44);
  writeFileSync(a, bytes);
  writeFileSync(b, bytes);
  assert.equal(replayDelta(a, b, frames).max, 0);
  assert.throws(() => replayDelta(a, a, frames), /引用/);
  assert.throws(() => replayDelta(a, b, frames + 1), /长度/);
  bytes.writeFloatLE(-0.125, bytes.length - 4);
  writeFileSync(b, bytes);
  assert.deepEqual(replayDelta(a, b, frames), { max: 0.125, worstFrame: 32768 });
  bytes.writeFloatLE(NaN, 44);
  writeFileSync(b, bytes);
  assert.throws(() => replayDelta(a, b, frames), /非有限/);
  bytes[2]++;
  writeFileSync(b, bytes);
  assert.throws(() => replayDelta(a, b, frames), /格式/);
});
