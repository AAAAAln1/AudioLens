// node scripts/live/stage.mjs exec L10 node --import tsx scripts/live/preset-overhead.mjs [--recompute preset-overhead-XXXXXX]
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { now, print, root, safe, sha, sourceFiles, write } from "./io.mjs";
import { context, fixture, protocol, recompute, schedule } from "./preset-overhead-check.mjs";

function pcm(channels) {
  assert.equal(channels.length, protocol.channels);
  return Buffer.concat(
    channels.map((channel) => {
      assert.ok(channel instanceof Float32Array && channel.length === protocol.frames);
      assert.ok(channel.every(Number.isFinite), "PCM 含非有限值");
      return Buffer.from(channel.buffer, channel.byteOffset, channel.byteLength);
    }),
  );
}

async function collect(directory, identity) {
  const sourceHash = sha(JSON.stringify(sourceFiles()));
  const { decodeWav } = await import("../../src/core/audio/wav.ts");
  const { createDefaultState } = await import("../../src/core/params/defaults.ts");
  const { buildPresetState, getBuiltInPreset } = await import("../../src/core/params/builtin-presets.ts");
  const { useBuiltInPreset } = await import("../../src/app/useBuiltInPreset.ts");
  const { processProduct } = await import("../../src/core/process/product-chain.ts");
  const wav = fs.readFileSync(safe(root, fixture));
  assert.equal(sha(wav), protocol.fixtureHash);
  const { samples, sampleRate } = decodeWav(wav);
  assert.equal(sampleRate, protocol.sampleRate);
  const input = samples.map((channel) => {
    const repeated = new Float32Array(channel.length * protocol.repetitions);
    for (let i = 0; i < protocol.repetitions; i++) repeated.set(channel, i * channel.length);
    return repeated;
  });
  const save = (name, bytes) => {
    fs.writeFileSync(path.join(directory, name), bytes, { flag: "wx" });
    return sha(bytes);
  };
  const definition = getBuiltInPreset(protocol.preset);
  assert.ok(definition, "缺少 Studio 内置预设");
  const direct = buildPresetState(definition, protocol.intensity, createDefaultState()).state;
  const raw = {
    protocol,
    identity,
    sourceHash,
    node: process.version,
    command: ["node", ...process.execArgv, "scripts/live/preset-overhead.mjs"],
    inputHash: save("input.f32", pcm(input)),
    paramsHash: save("params.json", JSON.stringify(direct)),
    startedUtc: now(),
    samples: [],
  };
  const begin = process.hrtime.bigint();
  for (const [i, slot] of schedule().entries()) {
    const base = createDefaultState();
    const channels = input.map((channel) => channel.slice());
    let result, applied;
    // 两组共用同一渲染入口。预设查找、构建和应用计入预设组，复制、散列及写盘均在计时外。
    async function render(params) {
      applied = params;
      result = await processProduct(channels, sampleRate, params);
      return { cancelled: false, result };
    }
    const action = useBuiltInPreset({ getParams: () => base, applyParams: render, isBusy: () => false });
    const start = process.hrtime.bigint();
    if (slot.mode === "direct") await render(direct);
    else await action.apply(protocol.preset, protocol.intensity);
    const end = process.hrtime.bigint();
    assert.ok(result && applied, "未执行 Studio 渲染");
    const { samples: output, ...metadata } = result;
    raw.samples.push({
      slot,
      startNs: String(start),
      endNs: String(end),
      sampleRate: result.sampleRate,
      frames: output[0].length,
      inputHash: sha(pcm(channels)),
      paramsHash: sha(JSON.stringify(applied)),
      outputHash: save(`${i}.f32`, pcm(output)),
      resultHash: save(`${i}.json`, JSON.stringify(metadata)),
    });
  }
  raw.elapsedMonotonicMs = Number(process.hrtime.bigint() - begin) / 1e6;
  raw.endedUtc = now();
  write(path.join(directory, "raw.json"), raw);
}

async function main() {
  const { review, identity } = context();
  const args = process.argv.slice(2);
  if (args.length) {
    assert.ok(
      args.length === 2 && args[0] === "--recompute" && /^preset-overhead-[a-zA-Z0-9]{6}$/.test(args[1]),
      "复算需要当前 review 中的 preset-overhead-XXXXXX 目录名",
    );
    return recompute(safe(review, args[1]), identity);
  }
  assert.equal(process.version, "v22.19.0");
  const directory = fs.mkdtempSync(path.join(review, "preset-overhead-"));
  print({ directory: path.relative(root, directory), formal: false });
  try {
    await collect(directory, identity);
    const result = recompute(directory, identity);
    write(path.join(directory, "diagnostic.json"), result);
    return result;
  } catch (error) {
    write(path.join(directory, "error.json"), { formal: false, message: error.message, endedUtc: now() });
    throw error;
  }
}

try {
  const result = await main();
  print(result);
  process.exitCode = result.exitCode;
} catch (error) {
  process.stderr.write(`${error.stack}\n`);
  process.exitCode = 3;
}
