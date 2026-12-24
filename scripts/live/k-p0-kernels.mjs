import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { hash, root, safe, sha } from "./io.mjs";
import { checkTaps } from "./k-p0-judge.mjs";

export const wasmPath = "native/target/wasm32-unknown-unknown/release/audiolens_live.wasm";
export const exePath = "native/target/release/examples/k_p0.exe";
export const variable = [1, 127, 240, 17, 480, 513];

export async function loadWasm() {
  process.env.TSX_DISABLE_CACHE = "1";
  const { tsImport } = await import("tsx/esm/api");
  const { LiveKernel } = await tsImport("../../src/core/live/kernel.ts", import.meta.url);
  const bytes = fs.readFileSync(safe(root, wasmPath));
  const module = new WebAssembly.Module(bytes);
  return { sha256: sha(bytes), create: (rate) => new LiveKernel(module, rate) };
}

export function renderWasm(create, input, { rate, channels, layout }) {
  const kernel = create(rate);
  const latencyFrames = kernel.api.latency();
  if (!Number.isInteger(latencyFrames) || latencyFrames < 0 || latencyFrames > rate) throw Error("WASM 延迟越界");
  const frames = input.length / channels;
  const blocks = layout === "var" ? variable : [Number(layout)];
  const output = new Float32Array((frames + latencyFrames) * 2);
  const a = kernel.planes;
  let tapError = null,
    calls = 0,
    processed = 0;
  // 源帧结束时截短最后一块，额外的排空调用不计入源时长。
  for (let start = 0; start < frames + latencyFrames; ) {
    const end = start < frames ? frames : frames + latencyFrames;
    const n = Math.min(blocks[calls++ % blocks.length], end - start);
    if (!Number.isInteger(n) || n < 1 || n > a[0].length) throw Error("块长越界");
    for (let i = 0; i < n; i++) {
      const at = (start + i) * channels;
      if (start >= frames) a[0][i] = a[1][i] = 0;
      else if (channels === 1) a[0][i] = a[1][i] = input[at] * Math.fround(Math.SQRT1_2);
      else {
        a[0][i] = input[at];
        a[1][i] = input[at + 1];
      }
    }
    if (!kernel.run(n)) throw Error(`WASM render failed at frame ${start}`);
    if (start < frames) processed += n;
    tapError ??= checkTaps(input, channels, start, n, a);
    for (let i = 0; i < n; i++) {
      output[2 * (start + i)] = a[4][i];
      output[2 * (start + i) + 1] = a[5][i];
    }
    start += n;
  }
  const invalidSamples = Number(kernel.api.fault_count(kernel.handle));
  return {
    output,
    tapError,
    metadata: { rate, channels, layout, frames: String(processed), latencyFrames, invalidSamples, calls },
  };
}

export function parseNative(stdout, request) {
  const m = JSON.parse(stdout);
  if (
    !m ||
    Object.keys(m).sort().join() !== "channels,frames,invalidSamples,latencyFrames,layout,rate" ||
    m.rate !== request.rate ||
    m.channels !== request.channels ||
    m.layout !== request.layout ||
    typeof m.frames !== "string" ||
    !/^(0|[1-9]\d*)$/.test(m.frames) ||
    ![m.latencyFrames, m.invalidSamples].every((x) => Number.isSafeInteger(x) && x >= 0)
  )
    throw Error("原生输出契约错误");
  return m;
}

export function renderNative(directory, input, request, record) {
  const { rate, channels, layout } = request;
  const scratch = fs.mkdtempSync(path.join(directory, "pcm-"));
  const source = path.join(scratch, "input.f32"),
    target = path.join(scratch, "output.f32");
  const relative = (file) => path.relative(root, file).replaceAll("\\", "/");
  const args = [String(rate), String(channels), layout, relative(source), relative(target)];
  record.nativeCommand = [exePath, ...args];
  try {
    fs.writeFileSync(source, input, { flag: "wx" });
    if (hash(source) !== record.inputHash) throw Error("原生输入文件散列不符");
    const result = spawnSync(safe(root, exePath), args, {
      cwd: root,
      windowsHide: true,
      encoding: "utf8",
      timeout: 180000,
      maxBuffer: 65536,
    });
    record.nativeExitCode = result.status;
    record.stdout = result.stdout;
    record.stderr = result.stderr;
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error(`原生处理失败 ${result.status}`);
    const stat = fs.lstatSync(target);
    if (!stat.isFile() || stat.size > (input.length / channels + rate) * 8)
      throw Error(`原生输出尺寸异常 ${stat.size}`);
    const bytes = fs.readFileSync(target);
    record.outputHash = sha(bytes);
    if (bytes.length % 4) throw Error(`原生输出截断 ${bytes.length}`);
    const output = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
    return { output, metadata: parseNative(result.stdout, request) };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}
