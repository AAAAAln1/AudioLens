import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { pathToFileURL, fileURLToPath } from "node:url";
import { fixture, fixtureHash } from "./studio-compare-check.mjs";
import { safe, sha, write } from "./io.mjs";

const [directory] = process.argv.slice(2);
const load = (name) => import(pathToFileURL(safe(process.cwd(), `src/core/${name}.ts`)).href);
const { decodeWav } = await load("audio/wav");
const { measure } = await load("measure/index");
const { createDefaultState } = await load("params/defaults");
const { processProduct } = await load("process/product-chain");

function pcm(samples, sampleRate) {
  assert.equal(sampleRate, 48000);
  assert.equal(samples.length, 2);
  return Buffer.concat(
    samples.map((channel) => {
      assert.ok(channel instanceof Float32Array && channel.length === 48000 && channel.every(Number.isFinite));
      return Buffer.from(channel.buffer, channel.byteOffset, channel.byteLength);
    }),
  );
}

const wav = fs.readFileSync(safe(process.cwd(), fixture));
assert.equal(sha(wav), fixtureHash);
const { samples, sampleRate } = decodeWav(wav);
const inputHash = sha(pcm(samples, sampleRate));
const params = createDefaultState();
const paramsHash = sha(JSON.stringify(params));
const metricsBefore = measure(samples, sampleRate);
const stop = path.join(directory, "stop");
const script = fileURLToPath(new URL("./studio-compare-sampler.ps1", import.meta.url));
const sampler = spawn(
  "powershell.exe",
  ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, String(process.pid), stop],
  {
    stdio: ["ignore", "pipe", "inherit"],
    windowsHide: true,
    timeout: 70000,
  },
);
let csv = "";
const closed = once(sampler, "close");
const ready = new Promise((resolve) => {
  sampler.stdout.setEncoding("ascii").on("data", (chunk) => {
    csv += chunk;
    if (csv.includes("\n")) resolve();
  });
});
// 首次快照确认后才开始。仅 processProduct 计时，结束快照前不散列、不写 PCM。
let result, startNs, endNs, samplerExitCode;
try {
  await Promise.race([
    ready,
    closed.then(() => {
      throw Error("sampler stopped before start");
    }),
  ]);
  startNs = process.hrtime.bigint();
  result = await processProduct(samples, sampleRate, params, { metricsBefore });
  endNs = process.hrtime.bigint();
} finally {
  write(stop, "done");
  [samplerExitCode] = await closed;
  write(path.join(directory, "commit.csv"), csv);
}
assert.equal(samplerExitCode, 0);
const heapUsedBytes = process.memoryUsage().heapUsed;
const output = pcm(result.samples, result.sampleRate);
fs.writeFileSync(path.join(directory, "output.f32"), output, { flag: "wx" });
const records = csv
  .trim()
  .split(/\r?\n/)
  .map((line) => line.split(",").map(Number));
const frequency = records[0][1];
const trace = records.map(([pid, hz, ...values]) => {
  assert.equal(pid, process.pid);
  assert.equal(hz, frequency);
  assert.equal(values.length, 3);
  return values;
});
write(path.join(directory, "render.json"), {
  pid: process.pid,
  samplerExitCode,
  fixtureHash,
  inputHash,
  paramsHash,
  outputHash: sha(output),
  startNs: String(startNs),
  endNs: String(endNs),
  heapUsedBytes,
  frequency,
  trace,
});
