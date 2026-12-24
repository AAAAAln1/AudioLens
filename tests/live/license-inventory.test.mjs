import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { hash, read, root } from "../../scripts/live/io.mjs";
import { collectLicenses } from "../../scripts/live/license-inventory.mjs";

function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "audiolens-licenses-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("拒绝非空目录和文件，不覆盖原内容", (t) => {
  const dir = temporary(t);
  const existing = path.join(dir, "inventory.json");
  fs.writeFileSync(existing, "keep");
  for (const input of [dir, existing]) assert.throws(() => collectLicenses(input), /空目录/);
  assert.equal(fs.readFileSync(existing, "utf8"), "keep");
});

test("离线提取两份 Cargo 锁、npm 运行依赖、Node 和 Loader，逐份复算内容摘要", (t) => {
  const dir = temporary(t);
  const report = collectLicenses(dir);
  const { packages, lockOnly, locks, summary } = report;
  t.diagnostic(JSON.stringify(summary));
  t.diagnostic(JSON.stringify(packages.filter((p) => p.issues.length).map((p) => [p.name, ...p.issues])));
  assert.deepEqual(read(path.join(dir, "inventory.json")), report);
  assert.equal(report.review, "PENDING");
  assert.doesNotMatch(JSON.stringify(report), /[a-z]:[\\/]|[\\/]Users[\\/]|\.cargo[\\/]|https?:\/\//i);
  assert.deepEqual(
    locks.map((entry) => entry.lock),
    ["native/Cargo.lock", "native/desktop/Cargo.lock", "package-lock.json"],
  );
  for (const entry of locks) {
    const file = path.join(root, entry.lock);
    assert.equal(hash(file), entry.sha256);
    if (entry.lock === "package-lock.json") continue;
    assert.equal(entry.exitCode, 0);
    assert.ok(entry.available && entry.command.includes("--locked") && entry.command.includes("--offline"));
    const selected = packages.filter((item) => item.lock === entry.lock);
    assert.ok(selected.some((p) => p.name === "serde" && p.texts.length >= 2));
    const sums = [...fs.readFileSync(file, "utf8").matchAll(/^checksum = "(\w+)"/gm)].map((m) => m[1]);
    const all = selected.concat(lockOnly.filter((item) => item.lock === entry.lock));
    assert.deepEqual(all.map((p) => p.checksum).sort(), sums.sort());
  }
  const npm = packages.filter((p) => p.ecosystem === "npm");
  const locked = read(path.join(root, "package-lock.json")).packages;
  assert.deepEqual(
    npm.map((p) => p.location),
    Object.keys(locked)
      .filter((k) => k && !locked[k].dev && !locked[k].devOptional)
      .sort(),
  );
  for (const item of npm) {
    assert.equal(item.version, locked[item.location].version);
    assert.ok(item.texts.length, item.name);
  }
  const byName = (name) => packages.find((p) => p.name === name);
  assert.equal(byName("ws").texts[0].sha256, hash(path.join(root, "node_modules/ws/LICENSE")));
  assert.equal(byName("node").texts[0].sha256, hash(path.join(path.dirname(process.execPath), "LICENSE")));
  const ffmpeg = byName("@ffmpeg/core");
  assert.ok(ffmpeg.issues.includes("verify-corresponding-source-and-distribution"));
  assert.ok(ffmpeg.texts.some((text) => text.sha256 === hash(path.join(root, "licenses/GPL-2.0.txt"))));
  const dll = byName("WebView2Loader.dll");
  assert.equal(dll.provider, `webview2-com-sys@${byName("webview2-com-sys").version}`);
  assert.equal(dll.license, null);
  assert.ok(dll.issues.includes("verify-microsoft-sdk-redistribution-terms"));
  assert.match(dll.sourceSha256, /^[a-f0-9]{64}$/);
  if (fs.existsSync(path.join(root, dll.binary))) assert.equal(dll.sourceSha256, dll.binarySha256);
  else assert.ok(dll.issues.includes("loader-unavailable"));
  const files = new Set(["inventory.json"]);
  for (const item of packages) {
    if (!item.texts.length) assert.ok(item.issues.includes("no-license-text"));
    for (const text of item.texts) {
      assert.equal(text.output, `texts/${text.sha256}.txt`);
      const file = path.join(dir, text.output);
      assert.equal(hash(file), text.sha256);
      assert.equal(fs.statSync(file).size, text.bytes);
      files.add(text.output);
    }
  }
  assert.equal(files.size, summary.uniqueTexts + 1);
  assert.deepEqual(
    new Set(fs.readdirSync(dir, { recursive: true }).map((file) => file.replaceAll("\\", "/"))),
    files.add("texts"),
  );
});

test("缺件、敏感内容和安装版本不符时不生成替代文本，并识别 Loader 字节变化", (t) => {
  const dir = temporary(t);
  const original = fs.readFileSync;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const name = String(file).replaceAll("\\", "/");
    if (name.endsWith("/node_modules/vue/LICENSE")) throw Error("private-marker");
    if (name.endsWith("/node_modules/ws/LICENSE")) return Buffer.from("-----BEGIN CERTIFICATE-----\nprivate-marker");
    if (name.endsWith("/node_modules/nanoid/package.json")) return JSON.stringify({ name: "nanoid", version: "0" });
    if (name.endsWith("/x64/WebView2Loader.dll")) return Buffer.from("different-loader");
    return original(file, ...args);
  });
  const report = collectLicenses(dir);
  for (const name of ["vue", "ws", "nanoid"]) {
    const item = report.packages.find((p) => p.ecosystem === "npm" && p.name === name);
    assert.deepEqual(item.texts, []);
    assert.ok(item.issues.includes("no-license-text"));
  }
  assert.doesNotMatch(JSON.stringify(report), /private-marker/);
  const loader = report.packages.find((item) => item.ecosystem === "binary");
  assert.ok(loader.issues.includes(loader.binarySha256 ? "loader-hash-mismatch" : "loader-unavailable"));
});
