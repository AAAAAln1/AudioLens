import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { renderOffline } from "../../scripts/live/offline-render.mjs";
import { OutputTransaction, wavWriter } from "../../scripts/live/offline-render-io.ts";
import { decodeWav, encodeWav } from "../../src/core/audio/wav.ts";
import { buildPresetState, getBuiltInPreset } from "../../src/core/params/builtin-presets.ts";
import { processProduct } from "../../src/core/process/product-chain.ts";

const entry = fileURLToPath(new URL("../../scripts/live/offline-render.mjs", import.meta.url));

function fixture(t, frames = 12001, channels = 1, sampleRate = 48000) {
  const dir = fs.mkdtempSync(join(tmpdir(), "offline-render-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, "输入 音轨.wav");
  const output = join(dir, "完成.wav");
  const paramsOut = join(dir, "参数.json");
  const samples = Array.from({ length: channels }, (_, c) =>
    Float32Array.from(
      { length: frames },
      (_, i) => 0.1 * Math.sin((2 * Math.PI * i * (317 + c * 296)) / sampleRate) + 0.05 * Math.sin(i * 0.003),
    ),
  );
  const bytes = Buffer.from(encodeWav(samples, { sampleRate, bitDepth: 32 }));
  fs.writeFileSync(input, bytes);
  return { dir, input, output, paramsOut, samples, bytes };
}

function cli(args, exit = 0, bundled) {
  const command = bundled ? [bundled] : ["--import", "tsx", entry];
  const result = spawnSync(process.execPath, [...command, ...args, "--json"], { encoding: "utf8", timeout: 60000 });
  assert.ifError(result.error);
  assert.equal(result.status, exit, result.stderr || result.stdout);
  assert.equal(exit ? result.stdout : result.stderr, "");
  const report = JSON.parse(exit ? result.stderr : result.stdout);
  if (exit) assert.match(report.message, /[\u4e00-\u9fff]/);
  return report;
}

function readBack(file, frames, channels, rate, depth) {
  const bytes = fs.readFileSync(file);
  const length = frames * channels * (depth / 8);
  assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt16LE(20), depth === 32 ? 3 : 1);
  assert.equal(bytes.readUInt16LE(22), channels);
  assert.equal(bytes.readUInt32LE(24), rate);
  assert.equal(bytes.readUInt16LE(34), depth);
  assert.equal(bytes.readUInt32LE(40), length);
  assert.equal(bytes.length, 44 + length + (length % 2));
  const samples =
    depth === 24
      ? Array.from({ length: channels }, (_, c) =>
          Float32Array.from({ length: frames }, (_, i) => bytes.readIntLE(44 + (i * channels + c) * 3, 3) / 8388608),
        )
      : decodeWav(bytes).samples;
  for (const channel of samples) {
    assert.equal(channel.length, frames);
    assert.ok(channel.every(Number.isFinite));
    assert.ok(channel.some((value) => Math.abs(value) > 0.001));
  }
  return samples;
}

test("独立进程按中文预设和重复参数渲染，跨块立体声逐样本对比 Studio", async (t) => {
  const frames = 211237;
  const { input, output, paramsOut, samples, bytes } = fixture(t, frames, 2);
  const report = cli([
    "render",
    input,
    output,
    "--preset",
    "通用音质增强",
    "--strength",
    "strong",
    "--param",
    "filter.highPassHz=120",
    "--param",
    "saturation.enabled=false",
    "--params-out",
    paramsOut,
  ]);
  assert.equal(report.engine, "studio-product-chain");
  assert.equal(report.preset, "general-enhance");
  assert.equal(report.outputFrames, frames);
  assert.ok(report.outputChunks > 1);
  const snapshot = JSON.parse(fs.readFileSync(paramsOut, "utf8"));
  assert.equal(snapshot.params["filter.highPassHz"], 120);
  assert.equal(snapshot.params["saturation.enabled"], false);
  assert.equal(snapshot.params["output.dither"], "none");
  assert.equal(snapshot.params["output.bitDepth"], "32");
  const { state } = buildPresetState(getBuiltInPreset("general-enhance"), "strong");
  for (const [key, value] of Object.entries({
    "filter.highPassHz": 120,
    "saturation.enabled": false,
    "output.bitDepth": "32",
    "output.dither": "none",
  }))
    state[key] = { value, source: "user", reason: null };
  const reference = await processProduct(samples, 48000, state);
  const actual = readBack(output, frames, 2, 48000, 32);
  for (let c = 0; c < 2; c++) {
    assert.ok(actual[c].some((v, i) => Math.abs(v - samples[c][i]) > 0.001));
    assert.ok(actual[c].every((v, i) => Math.abs(v - reference.samples[c][i]) <= 1e-6));
  }
  assert.deepEqual(fs.readFileSync(input), bytes);
});

test("按发行配置打包同名 SSR 脚本，无 tsx 导出奇数帧 24 位 WAV", async (t) => {
  const { dir, input, output } = fixture(t, 17001, 1, 44100);
  await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    mode: "production",
    logLevel: "warn",
    ssr: { noExternal: true },
    build: {
      ssr: entry,
      target: "node22",
      outDir: dir,
      emptyOutDir: false,
      minify: false,
      rollupOptions: { output: { entryFileNames: "offline-render.mjs", inlineDynamicImports: true } },
    },
  });
  const bundled = join(dir, "offline-render.mjs");
  const report = cli(
    ["export", input, output, "--preset=general-enhance", "--strength=light", "--bit-depth", "24"],
    0,
    bundled,
  );
  assert.equal(report.mode, "export");
  readBack(output, 17001, 1, 44100, 24);
  assert.equal(cli(["render", input, output], 4, bundled).reasonCode, "REVISION_CONFLICT");
});

test("API 在 96 kHz 原速写出 16 位 PCM，参数文件记录 TPDF", async (t) => {
  const { input, output, paramsOut } = fixture(t, 26001, 1, 96000);
  const result = await renderOffline({
    input,
    output,
    paramsOut,
    bitDepth: 16,
    params: [`eq.maxCut=${JSON.stringify(Array(17).fill(1))}`],
  });
  assert.equal(result.sampleRate, 96000);
  readBack(output, 26001, 1, 96000, 16);
  const snapshot = JSON.parse(fs.readFileSync(paramsOut, "utf8"));
  assert.equal(snapshot.params["output.dither"], "tpdf");
  assert.equal(snapshot.sampleRate, 96000);
  assert.equal(snapshot.params["output.sampleRate"], undefined);
  assert.deepEqual(snapshot.params["eq.maxCut"], Array(17).fill(1));
});

test("长于三块的来源按偏移读，短读短写后输出和正常路径一致", async (t) => {
  const frames = 291001;
  const { input, output, dir } = fixture(t, frames);
  const params = ["eq.enabled=false"];
  const read = fs.readSync;
  const write = fs.writeSync;
  const sizes = [];
  const reads = t.mock.method(fs, "readSync", (fd, buffer, offset, length, position) => {
    sizes.push(length);
    return read(fd, buffer, offset, Math.min(length, 64000), position);
  });
  const writes = t.mock.method(fs, "writeSync", (fd, buffer, offset, length) =>
    write(fd, buffer, offset, Math.min(length, 32000)),
  );
  const report = await renderOffline({ input, output, params });
  reads.mock.restore();
  writes.mock.restore();
  assert.equal(Math.max(...sizes), 96000 * 4);
  assert.ok(report.outputChunks >= 4);
  const normal = join(dir, "normal.wav");
  const baseline = await renderOffline({ input, output: normal, params });
  assert.equal(report.deterministicFingerprint, baseline.deterministicFingerprint);
  assert.deepEqual(fs.readFileSync(output), fs.readFileSync(normal));
  readBack(output, frames, 1, 48000, 32);
});

test("PCM24 输入最后七帧落在小块，能跨块重渲染", async (t) => {
  const { input, output, samples } = fixture(t, 96007);
  fs.writeFileSync(input, encodeWav(samples, { sampleRate: 48000, bitDepth: 24 }));
  const report = await renderOffline({ input, output });
  assert.equal(report.inputFrames, 96007);
  readBack(output, 96007, 1, 48000, 32);
});

test("缩小 RIFF 上限，跨块分卷后按索引复读每帧", (t) => {
  const { output, dir, samples } = fixture(t, 23);
  const transaction = new OutputTransaction();
  try {
    const writer = wavWriter(transaction, output, { channels: 1, sampleRate: 48000, totalSamples: 23 }, 24, 37 + 7 * 3);
    writer.push([samples[0].subarray(0, 12)]);
    writer.push([samples[0].subarray(12)]);
    const { index } = writer.finish();
    transaction.commit();
    const { parts } = JSON.parse(fs.readFileSync(index, "utf8"));
    assert.deepEqual(
      parts.map((part) => part.frames),
      [7, 7, 7, 2],
    );
    const pcm = parts.flatMap(({ file, frames }) => [...readBack(join(dir, file), frames, 1, 48000, 24)[0]]);
    assert.ok(pcm.every((value, i) => Math.abs(value - samples[0][i]) <= 1 / 8388608));
  } finally {
    transaction.dispose();
  }
});

test("拒绝覆盖输入、硬链接、既有参数和重复路径，所有原始字节保留", async (t) => {
  const { dir, input, output, paramsOut, bytes } = fixture(t);
  fs.linkSync(input, output);
  fs.writeFileSync(paramsOut, "保留");
  const fresh = join(dir, "新文件.wav");
  const before = fs.readdirSync(dir);
  for (const [dest, params] of [[input], [output], [fresh, input], [fresh, paramsOut], [fresh, fresh]]) {
    await assert.rejects(renderOffline({ input, output: dest, paramsOut: params }), { code: "EEXIST" });
  }
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.deepEqual(fs.readFileSync(input), bytes);
  assert.equal(fs.readFileSync(paramsOut, "utf8"), "保留");
});

test("发布前出现其他写入者，保留其输出并撤回本次参数文件", async (t) => {
  const { dir, input, output, paramsOut, bytes } = fixture(t);
  const link = fs.linkSync;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (to === output) fs.writeFileSync(output, "其他任务", { flag: "wx" });
    link(from, to);
  });
  await assert.rejects(renderOffline({ input, output, paramsOut }), { code: "EEXIST" });
  assert.deepEqual(fs.readFileSync(input), bytes);
  assert.equal(fs.readFileSync(output, "utf8"), "其他任务");
  assert.equal(fs.readdirSync(dir).length, 2);
});

test("第二次写入模拟磁盘满，清理两份临时文件", async (t) => {
  const { dir, input, output, paramsOut, bytes } = fixture(t);
  const write = fs.writeSync;
  let calls = 0;
  const hook = t.mock.method(fs, "writeSync", (...args) => {
    if (++calls === 2) throw Object.assign(new Error("磁盘满"), { code: "ENOSPC" });
    return write(...args);
  });
  await assert.rejects(renderOffline({ input, output, paramsOut }), { code: "ENOSPC" });
  hook.mock.restore();
  assert.equal(fs.readdirSync(dir).length, 1);
  assert.deepEqual(fs.readFileSync(input), bytes);
});

test("拒绝无效 Studio 单值、数组、原型键、强度与交叉约束", async (t) => {
  const { dir, input, output } = fixture(t);
  for (const param of [
    "unknown=1",
    "constructor=true",
    "eq.maxCut=[",
    "eq.maxCut=[1]",
    "peak.limiterMarginDb=0.5",
    "eq.enabled=1",
    "filter.highPassHz=",
    "filter.highPassHz=Infinity",
    "output.dither=tpdf",
    "output.sampleRate=44100",
  ]) {
    await assert.rejects(renderOffline({ input, output, params: [param] }), { code: "INVALID_PARAM" });
  }
  for (const args of [
    ["--param", "peak.limiterMarginDb=0.5"],
    ["--preset", "不存在"],
    ["--strength", "wrong"],
    ["--bit-depth", "8"],
    ["--params-out"],
    ["--unknown"],
  ]) {
    assert.equal(cli(["render", input, output, ...args], 2).reasonCode, "INVALID_PARAM");
  }
  assert.equal(fs.readdirSync(dir).length, 1);
});

test("截断、非有限输入和不支持采样率均拒绝，不留下输出", (t) => {
  const { dir, input, output, bytes } = fixture(t);
  fs.truncateSync(input, bytes.length - 4);
  cli(["export", input, output], 2);
  bytes.writeFloatLE(NaN, 44);
  fs.writeFileSync(input, bytes);
  cli(["render", input, output], 2);
  bytes.writeUInt32LE(8000, 24);
  fs.writeFileSync(input, bytes);
  assert.equal(cli(["render", input, output], 5).reasonCode, "UNSUPPORTED");
  assert.equal(fs.readdirSync(dir).length, 1);
});
